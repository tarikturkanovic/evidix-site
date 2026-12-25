// Cost tracking, token logging, spending limits and per-request retry budgets.
//
// Everything here is best-effort for LOGGING (a failed insert never breaks a customer's request) and
// fail-open for LIMITS when the database cannot be read (we log loudly), so a missing migration or a
// database blip cannot take the product down. Limits are enforced BEFORE credits are spent, so a refused
// request never charges the customer.

import { COSTS, LEGACY_COSTS } from './plans.js';

// ---- price tables (USD). Override with env vars when a provider changes its rates. ----
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v != null ? n : d; };

// Claude, per million tokens. Defaults are Claude Sonnet 5.5 list prices.
export const claudePrices = () => ({
  input: num(process.env.CLAUDE_PRICE_INPUT_PER_MTOK, 2),
  output: num(process.env.CLAUDE_PRICE_OUTPUT_PER_MTOK, 10),
  cacheWrite: num(process.env.CLAUDE_PRICE_CACHE_WRITE_PER_MTOK, 2.5),
  cacheRead: num(process.env.CLAUDE_PRICE_CACHE_READ_PER_MTOK, 0.2),
});
export function claudeCostUsd(u = {}) {
  const p = claudePrices();
  return ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output
    + (u.cache_creation_input_tokens || 0) * p.cacheWrite + (u.cache_read_input_tokens || 0) * p.cacheRead) / 1e6;
}

// Seedance 2.5 through the Higgsfield API, USD per second of output. Published list rates; VERIFY against the
// provider's billing (see docs/PRICING-DEPLOY.md) and override with HF_USD_PER_SEC_480P / HF_USD_PER_SEC_720P.
export const renderRates = () => ({ '480p': num(process.env.HF_USD_PER_SEC_480P, 0.118), '720p': num(process.env.HF_USD_PER_SEC_720P, 0.265) });
export const renderCostUsd = (resolution, seconds) => (renderRates()[resolution] || 0) * (seconds || 0);

// ---- per-request budget: stops runaway retries ----
export function createTracker({ maxUsd, maxCalls } = {}) {
  const limitUsd = maxUsd ?? num(process.env.REQUEST_BUDGET_USD, 1.0);
  const limitCalls = maxCalls ?? num(process.env.REQUEST_MAX_CALLS, 12);
  const t = {
    calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, limitUsd, limitCalls,
    // Called before every model call. Throws once the request has used its budget.
    assert() {
      if (t.calls >= t.limitCalls) throw Object.assign(new Error(`budget: call limit reached (${t.calls})`), { code: 'BUDGET', category: 'budget' });
      if (t.costUsd >= t.limitUsd) throw Object.assign(new Error(`budget: cost limit reached ($${t.costUsd.toFixed(3)})`), { code: 'BUDGET', category: 'budget' });
    },
    // Called after every model call with the provider's usage object.
    record(usage = {}) {
      t.calls += 1;
      t.inputTokens += (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
      t.outputTokens += usage.output_tokens || 0;
      t.costUsd += claudeCostUsd(usage);
    },
  };
  return t;
}

// Provider responses sometimes include what a request cost. Keep any such fields so real costs can be verified
// without console access. Returns a small flat object, never anything that looks like a secret.
export function costFields(raw, depth = 0, path = '') {
  const out = {};
  if (!raw || typeof raw !== 'object' || depth > 3) return out;
  for (const [k, v] of Object.entries(raw)) {
    const p = path ? path + '.' + k : k;
    if (/secret|token|key|auth|password/i.test(k)) continue;
    if (v && typeof v === 'object') Object.assign(out, costFields(v, depth + 1, p));
    else if (/cost|price|usd|charge|credit|billing|amount/i.test(k) && (typeof v === 'number' || (typeof v === 'string' && v.length < 40))) out[p] = v;
  }
  return out;
}

// ---- database helpers (service-role client passed in) ----
export async function logUsage(db, row) {
  try {
    const { error } = await db.from('api_usage').insert(toRow(row));
    if (error) console.error('[usage] log failed:', error.message);
  } catch (e) { console.error('[usage] log failed:', e.message); }
}
const toRow = (row) => ({
  user_id: row.userId || null, kind: row.kind, provider: row.provider || (row.kind === 'claude' ? 'anthropic' : 'higgsfield'), model: row.model || null,
  action: row.action || null, input_tokens: row.inputTokens || 0, output_tokens: row.outputTokens || 0,
  calls: row.calls || 0, units: row.units ?? null, est_cost_usd: row.costUsd ?? 0, ok: row.ok ?? null,
  ref: row.ref || null, meta: row.meta || null,
});

export async function markUsage(db, kind, ref, patch) {
  try {
    const { error } = await db.from('api_usage').update(patch).eq('kind', kind).eq('ref', ref);
    if (error) console.error('[usage] mark failed:', error.message);
  } catch (e) { console.error('[usage] mark failed:', e.message); }
}

// ---------------------------------------------------------------------------------------------------
// Spending limits. Design goals:
//  1. A paying customer must never be refused for credits they own. Legitimate use is bounded by the credits
//     that exist, so every cap is at least as high as what the credits outstanding could ever cost
//     (see worstUsdPerCredit). The caps therefore only bind when something is WRONG: a bug that grants or spends
//     credits wrongly, a misconfigured rate, a stolen card or script burst, or a runaway loop.
//  2. Parallel requests cannot all slip under a cap. A request first RESERVES its estimated cost by inserting a
//     usage row, then reads the total (which now includes itself and every reservation made before it).
//     If the total is over the cap it removes its own reservation and is refused, before any credits are taken.
//     When several requests race near a cap, the safe outcome is that a few are refused; the cap is never exceeded.
//  3. If the database cannot be read, requests are allowed (and the problem is logged loudly) rather than
//     taking the product down. Credits are still the hard limit in that case.
// ---------------------------------------------------------------------------------------------------

// Floors (USD). Real caps are max(floor, a multiple of the exposure from outstanding paid credits). Override with env vars.
export const limits = () => ({
  claude: { global: num(process.env.LIMIT_CLAUDE_DAILY_USD, 30), user: num(process.env.LIMIT_CLAUDE_USER_DAILY_USD, 45) },
  render: { global: num(process.env.LIMIT_RENDER_DAILY_USD, 200), user: num(process.env.LIMIT_RENDER_USER_DAILY_USD, 80) },
  monthly: { claude: num(process.env.LIMIT_CLAUDE_MONTHLY_USD, 400), render: num(process.env.LIMIT_RENDER_MONTHLY_USD, 3000) },
});

// The most one credit can cost us. Render: the highest provider cost per credit across current AND legacy rates.
// Claude: a generous flat figure (a worst-case 100-credit plan with retries costs about $0.40, i.e. 0.4 cents per credit).
export function worstUsdPerCredit(kind) {
  if (kind === 'claude') return num(process.env.LIMIT_CLAUDE_USD_PER_CREDIT, 0.01);
  const r = renderRates();
  return Math.max(...[COSTS, LEGACY_COSTS].flatMap((c) => ['480p', '720p'].map((res) => r[res] / c.renderPerSecond[res])));
}

async function spend(db, kind, sinceMs, userId) {
  const since = new Date(Date.now() - sinceMs).toISOString();
  const { data, error } = await db.rpc('usage_spend', { p_kind: kind, p_since: since, p_user: userId || null });
  if (error) throw new Error(error.message);
  return Number(data) || 0;
}
async function creditExposure(db) {
  const { data, error } = await db.rpc('credit_exposure');
  if (error) throw new Error(error.message);
  return Number(data) || 0;
}

// Pure decision, exported for tests. `s` holds spend including this request's own reservation.
export function decide(kind, s) {
  const L = limits(), bound = s.exposureCredits * worstUsdPerCredit(kind);
  const capDay = Math.max(L[kind].global, 1.25 * bound);     // everyone could use every outstanding credit today and still fit
  const capMonth = Math.max(L.monthly[kind], 2.5 * bound);   // a month allows one full refill on top
  const capUser = L[kind].user;
  if (s.globalMonth > capMonth) return { ok: false, status: 503, why: 'global_monthly', message: 'We are at capacity right now. Please try again later. You have not been charged.' };
  if (s.globalDay > capDay) return { ok: false, status: 503, why: 'global_daily', message: 'We are at capacity for today. Please try again later. You have not been charged.' };
  if (s.userDay > capUser) return { ok: false, status: 429, why: 'user_daily', message: 'You have reached your daily usage limit. It resets within 24 hours. You have not been charged.' };
  return { ok: true };
}

// Reserve `estUsd` of budget. Returns { ok:true, id } (id = the reservation row, to settle or release) or { ok:false, status, message, why }.
export async function reserve(db, { kind, userId, estUsd, action, ref }) {
  let id = null;
  try {
    const { data, error } = await db.from('api_usage').insert(toRow({ kind, userId, action, ref, costUsd: estUsd, meta: { reservation: true } })).select('id').single();
    if (error) throw new Error(error.message);
    id = data.id;
    const day = 24 * 3600e3, month = 30 * day;
    const [globalDay, userDay, globalMonth, exposureCredits] = await Promise.all([spend(db, kind, day, null), spend(db, kind, day, userId), spend(db, kind, month, null), creditExposure(db)]);
    const v = decide(kind, { globalDay, userDay, globalMonth, exposureCredits });
    if (!v.ok) {
      console.error(`[LIMIT] ${kind} request refused (${v.why}): day $${globalDay.toFixed(2)}, user $${userDay.toFixed(2)}, month $${globalMonth.toFixed(2)}, exposure ${exposureCredits} credits`);
      await db.from('api_usage').delete().eq('id', id);
      return v;
    }
    return { ok: true, id };
  } catch (e) {
    console.error('[usage] budget check unavailable, allowing request:', e.message);
    return { ok: true, id, unchecked: true };
  }
}
// After the work: replace the estimate with what actually happened.
export async function settle(db, id, row) {
  if (!id) return logUsage(db, row);
  try {
    const { error } = await db.from('api_usage').update(toRow(row)).eq('id', id);
    if (error) console.error('[usage] settle failed:', error.message);
  } catch (e) { console.error('[usage] settle failed:', e.message); }
}
// The request ended before using the provider at all (for example not enough credits): give the reservation back.
export async function release(db, id) {
  if (!id) return;
  try { await db.from('api_usage').delete().eq('id', id); } catch (e) { console.error('[usage] release failed:', e.message); }
}
