// Test harness: copies the real api/, lib/ and scripts/ into a temp folder next to stub `stripe` and
// `@supabase/supabase-js` packages, so the REAL handler code runs against an in-memory database.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export class FakeDB {
  constructor() { this.t = {}; this.seq = 1; this.rpcLog = []; this.failUsageRpc = false; }
  table(n) { return (this.t[n] ||= []); }
  client() { const db = this; return { from: (n) => new Q(db, n), rpc: (n, a) => Promise.resolve(db.rpc(n, a)), auth: { getUser: async (tok) => { const m = /^tok-(.+)$/.exec(tok || ''); return m ? { data: { user: { id: m[1], email: m[1] + '@test.dev' } } } : { data: { user: null } }; } } }; }
  profile(id) { return this.table('profiles').find((p) => p.id === id); }
  ledger(id) { return this.table('credit_ledger').filter((l) => l.user === id); }
  rpc(name, a) {
    this.rpcLog.push([name, a]);
    if (name === 'usage_spend') {
      if (this.failUsageRpc) return { data: null, error: { message: 'function usage_spend does not exist' } };
      const sum = this.table('api_usage').filter((r) => r.kind === a.p_kind && r.created_at >= a.p_since && (!a.p_user || r.user_id === a.p_user)).reduce((s, r) => s + Number(r.est_cost_usd || 0), 0);
      return { data: sum, error: null };
    }
    if (name === 'credit_exposure') { if (this.failUsageRpc) return { data: null, error: { message: 'no function' } }; return { data: this.table('profiles').filter((p) => ['active', 'trialing'].includes(p.subscription_status)).reduce((x, p) => x + (p.credits || 0), 0), error: null }; }
    const p = this.profile(a.p_user); if (!p) return { data: null, error: { message: 'no profile' } };
    if (name === 'spend_credits') { if (p.credits < a.p_cost) return { data: -1, error: null }; p.credits -= a.p_cost; this.table('credit_ledger').push({ user: a.p_user, delta: -a.p_cost, reason: a.p_reason }); return { data: p.credits, error: null }; }
    if (name === 'add_credits') { p.credits += a.p_amount; this.table('credit_ledger').push({ user: a.p_user, delta: a.p_amount, reason: a.p_reason }); return { data: p.credits, error: null }; }
    if (name === 'refill_credits') { p.credits = a.p_amount; this.table('credit_ledger').push({ user: a.p_user, delta: a.p_amount, reason: a.p_reason, refill: true }); return { data: p.credits, error: null }; }
    return { data: null, error: { message: 'unknown rpc ' + name } };
  }
}
class Q {
  constructor(db, name) { this.db = db; this.name = name; this.op = 'select'; this.f = []; this.mode = null; this.ret = false; }
  select(_c, opts) { if (this.op === 'select') this.opts = opts; else this.ret = true; return this; }
  insert(r) { this.op = 'insert'; this.row = r; return this; }
  update(p) { this.op = 'update'; this.patch = p; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(c, v) { this.f.push((r) => r[c] === v); return this; }
  in(c, vs) { this.f.push((r) => vs.includes(r[c])); return this; }
  gte(c, v) { this.f.push((r) => r[c] >= v); return this; }
  order() { return this; } limit() { return this; }
  single() { this.mode = 'single'; return this; } maybeSingle() { this.mode = 'maybe'; return this; }
  then(res, rej) { return Promise.resolve(this.exec()).then(res, rej); }
  exec() {
    const rows = this.db.table(this.name), hit = rows.filter((r) => this.f.every((fn) => fn(r)));
    const shape = (list) => { if (this.mode === 'single') return list[0] ? { data: list[0], error: null } : { data: null, error: { message: 'not found' } }; if (this.mode === 'maybe') return { data: list[0] || null, error: null }; return { data: list, error: null }; };
    if (this.op === 'select') { if (this.opts?.head) return { data: null, count: hit.length, error: null }; return shape(hit.map((r) => ({ ...r }))); } // copies, like a real database
    if (this.op === 'insert') {
      const r = { ...this.row }; if (this.name === 'stripe_events' && rows.some((x) => x.id === r.id)) return { data: null, error: { message: 'duplicate key' } };
      if (this.name === 'renders') { r.status ??= 'queued'; r.refunded ??= false; }
      if (r.id == null) r.id = this.name + '-' + this.db.seq++; if (!r.created_at) r.created_at = new Date().toISOString(); rows.push(r);
      return this.ret ? shape([r]) : { data: null, error: null };
    }
    if (this.op === 'update') { hit.forEach((r) => Object.assign(r, this.patch)); return this.ret ? shape(hit) : { data: null, error: null }; }
    if (this.op === 'delete') { this.db.t[this.name] = rows.filter((r) => !hit.includes(r)); return { data: null, error: null }; }
  }
}

export const fake = { stripeCalls: [], subs: {}, sessionLines: {} };
export function mockRes() { const r = { code: 200, body: null, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; }, send(b) { r.body = b; return r; }, end() { return r; } }; return r; }
export const mockReq = (o = {}) => ({ method: 'POST', headers: {}, query: {}, body: {}, ...o });
export const rawReq = (event) => Object.assign(Readable.from([Buffer.from(JSON.stringify(event))]), { method: 'POST', headers: { 'stripe-signature': 'sig' } });

export async function load(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidix-test-'));
  for (const d of ['api', 'lib', 'scripts']) fs.cpSync(path.join(root, d), path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const pkg = (name, code) => { const p = path.join(dir, 'node_modules', name); fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name, type: 'module', main: 'index.js', exports: './index.js' })); fs.writeFileSync(path.join(p, 'index.js'), code); };
  pkg('@supabase/supabase-js', 'export const createClient = () => globalThis.__fakeDB.client();');
  pkg('stripe', `export default class Stripe { constructor(){ const f=globalThis.__fakeStripe; this.webhooks={constructEvent:(b,s)=>{ if(s!=='sig') throw new Error('bad sig'); return JSON.parse(b.toString()); }};
    this.subscriptions={retrieve: async (id)=>f.subs[id]}; this.checkout={sessions:{create: async (a)=>{ f.stripeCalls.push(a); return {url:'https://stripe.test/'+f.stripeCalls.length}; }, listLineItems: async (id)=>({data:f.sessionLines[id]||[]})}};
    this.billingPortal={sessions:{create: async()=>({url:'https://portal.test'})}}; } }`);
  Object.assign(process.env, { SUPABASE_URL: 'http://x', SUPABASE_SERVICE_ROLE_KEY: 'x', STRIPE_SECRET_KEY: 'sk_test', STRIPE_WEBHOOK_SECRET: 'wh', ANTHROPIC_API_KEY: 'a', HIGGSFIELD_API_KEY: 'k:s', SITE_URL: 'https://t.test',
    STRIPE_PRICE_LITE_MONTH: 'price_lite_m', STRIPE_PRICE_LITE_YEAR: 'price_lite_y', STRIPE_PRICE_CREATOR2_MONTH: 'price_cr2_m', STRIPE_PRICE_CREATOR2_YEAR: 'price_cr2_y',
    STRIPE_PRICE_PRO2_MONTH: 'price_pro2_m', STRIPE_PRICE_PRO2_YEAR: 'price_pro2_y', STRIPE_PRICE_STUDIO2_MONTH: 'price_st2_m', STRIPE_PRICE_STUDIO2_YEAR: 'price_st2_y', ...env });
  globalThis.__fakeDB = new FakeDB(); globalThis.__fakeStripe = fake;
  const imp = (rel) => import(pathToFileURL(path.join(dir, rel)).href);
  return { dir, imp, db: globalThis.__fakeDB };
}
export const addUser = (db, id, p = {}) => db.table('profiles').push({ id, plan: 'free', subscription_status: 'none', credits: 0, billing_interval: null, ...p });
