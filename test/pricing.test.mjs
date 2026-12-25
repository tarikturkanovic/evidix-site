import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path'; import child from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { load, addUser, mockReq, mockRes, rawReq, fake } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRETS = { STRIPE_SECRET_KEY: 'sk_test_DO_NOT_LEAK_stripe', STRIPE_WEBHOOK_SECRET: 'whsec_DO_NOT_LEAK_hook', ANTHROPIC_API_KEY: 'sk-ant-DO_NOT_LEAK_claude', HIGGSFIELD_API_KEY: 'DO_NOT_LEAK_hf:DO_NOT_LEAK_hfsecret', SUPABASE_SERVICE_ROLE_KEY: 'DO_NOT_LEAK_service_role' };
const T = await load(SECRETS);
const plans = await T.imp('lib/plans.js');
const usage = await T.imp('lib/usage.js');
const { PLANS, COSTS, LEGACY_COSTS } = plans;
const db = T.db;
const settings = { idea: 'A shy robot finds a kitten in the rain', style: 'Cinematic', aspect: '16:9', mood: 'Emotional', audio: 'Voiceover', detail: 'standard', generator: 'Higgsfield', duration: 15 };

describe('plans and prices', () => {
  test('the four plans match the approved table', () => {
    const want = { lite: [9.99, 850], creator2: [29.99, 2250], pro2: [59.99, 4500], studio2: [129.99, 10500] };
    for (const [k, [price, credits]] of Object.entries(want)) { assert.equal(PLANS[k].price, price); assert.equal(PLANS[k].credits, credits); }
    assert.deepEqual(plans.PLAN_ORDER, Object.keys(want));
    assert.deepEqual(plans.BADGES, { pro2: 'Most Popular', studio2: 'Best Value' });
  });
  test('video allowances at 480p are 1, 3, 6, 14', () => {
    assert.deepEqual(plans.PLAN_ORDER.map((k) => plans.videoAllowance(PLANS[k].credits)), [1, 3, 6, 14]);
  });
  test('rates: 480p 25, 720p 50, planning 100', () => {
    assert.equal(COSTS.renderPerSecond['480p'], 25); assert.equal(COSTS.renderPerSecond['720p'], 50); assert.equal(COSTS.plan, 100); assert.equal(COSTS.improve, 100);
  });
  test('annual price is 15% off, charged once', () => {
    assert.equal(plans.ANNUAL_DISCOUNT, 0.15);
    assert.deepEqual(plans.PLAN_ORDER.map((k) => PLANS[k].annualPrice), [101.9, 305.9, 611.9, 1325.9]);
  });
  test('legacy plans keep their credits, price ids and rates', () => {
    assert.equal(PLANS.creator.credits, 2000); assert.equal(PLANS.pro.credits, 4200); assert.equal(PLANS.studio.credits, 8000);
    assert.equal(PLANS.pro.prices.month, 'price_1Udj3gHXLmWYiK454oSeR9qO');
    assert.equal(plans.planFromPriceId('price_1UeXjcHXLmWYiK45ucHHJAkM'), 'studio');
    assert.deepEqual(plans.costsFor('pro'), LEGACY_COSTS); assert.equal(LEGACY_COSTS.renderPerSecond['720p'], 40); assert.equal(plans.costsFor('pro2'), COSTS);
  });
  test('new price ids map to the new plans and intervals', () => {
    assert.equal(plans.planFromPriceId('price_pro2_y'), 'pro2'); assert.equal(plans.intervalFromPriceId('price_pro2_y'), 'year'); assert.equal(plans.intervalFromPriceId('price_lite_m'), 'month');
  });
  test('landing page numbers match lib/plans.js', () => {
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const rows = [...html.matchAll(/\{ name: '(\w+)', price: ([\d.]+), credits: (\d+)/g)].map((m) => [m[1], +m[2], +m[3]]);
    assert.deepEqual(rows, plans.PLAN_ORDER.map((k) => [PLANS[k].name, PLANS[k].price, PLANS[k].credits]));
    assert.match(html, /DISCOUNT = 0\.15/); assert.match(html, /RATE480 = 25/);
  });
});

// Profitability guard. Any future price/credit edit that makes a plan lose money at full use fails this test.
describe('profitability at full credit use', () => {
  const stripeFee = (x) => x * 0.029 + 0.3;
  const R = usage.renderRates();
  const costPerCredit = { '480p': R['480p'] / COSTS.renderPerSecond['480p'], '720p': R['720p'] / COSTS.renderPerSecond['720p'] };
  const claudePerCredit = 0.4 / COSTS.plan; // worst-case plan generation, all retries
  for (const k of plans.PLAN_ORDER) for (const yearly of [false, true]) {
    test(`${k} ${yearly ? 'yearly' : 'monthly'} stays profitable (720p, 5% failures) with a 30% margin`, () => {
      const p = PLANS[k]; const rev = yearly ? p.annualPrice / 12 : p.price; const fee = yearly ? stripeFee(p.annualPrice) / 12 : stripeFee(p.price);
      const renderCost = p.credits * costPerCredit['720p'] * 1.05;
      assert.ok(rev - fee - renderCost > 0.3 * rev, `${k} render margin too thin`);
      const planningWorst = p.credits * claudePerCredit; // every credit spent on worst-case planning (extreme)
      assert.ok(rev - fee - planningWorst > 0, `${k} loses money if every credit is spent on worst-case planning`);
    });
  }
  test('legacy plans stay profitable at their own rates', () => {
    for (const k of ['creator', 'pro', 'studio']) { const p = PLANS[k]; const cost = p.credits * (R['720p'] / LEGACY_COSTS.renderPerSecond['720p']) * 1.05; assert.ok(p.price - stripeFee(p.price) - cost > 0, k); }
  });
});

describe('usage tracking and budgets', () => {
  test('claude cost from tokens', () => { assert.equal(+usage.claudeCostUsd({ input_tokens: 1e6, output_tokens: 1e6 }).toFixed(2), 12); });
  test('render cost from seconds', () => { assert.equal(+usage.renderCostUsd('480p', 15).toFixed(3), 1.77); assert.equal(+usage.renderCostUsd('720p', 10).toFixed(2), 2.65); });
  test('tracker stops runaway calls and cost', () => {
    const t = usage.createTracker({ maxUsd: 0.05, maxCalls: 3 });
    t.assert(); t.record({ input_tokens: 1000, output_tokens: 3000 }); assert.ok(t.costUsd > 0.03); t.assert();
    t.record({ output_tokens: 3000 }); assert.throws(() => t.assert(), (e) => e.code === 'BUDGET');
    const c = usage.createTracker({ maxUsd: 99, maxCalls: 1 }); c.record({}); assert.throws(() => c.assert(), (e) => e.code === 'BUDGET');
  });
  test('costFields keeps cost-like fields and never secrets', () => {
    const f = usage.costFields({ status: 'completed', cost: 0.12, billing: { usd_charged: '0.12', api_key: 'sk-secret' }, video: { url: 'u' }, token: 'zzz' });
    assert.deepEqual(f, { cost: 0.12, 'billing.usd_charged': '0.12' });
  });
});

describe('Claude retries are bounded and usage is logged', () => {
  test('bad outputs: at most 2 plan attempts, tokens recorded, then a budget stop', async () => {
    const gen = await T.imp('lib/generate.js');
    let calls = 0; const fetchImpl = async () => { calls++; return { ok: true, json: async () => ({ content: [{ text: 'no json here' }], stop_reason: 'end_turn', usage: { input_tokens: 4000, output_tokens: 6000 } }) }; };
    const tracker = usage.createTracker();
    await assert.rejects(gen.generatePlan(settings, { fetchImpl, tracker }), (e) => e.code === 'GENERATION_FAILED');
    assert.equal(calls, 2); assert.equal(tracker.calls, 2); assert.equal(tracker.outputTokens, 12000);
    const t2 = usage.createTracker({ maxCalls: 1 }); calls = 0;
    await assert.rejects(gen.generatePlan(settings, { fetchImpl, tracker: t2 }), (e) => e.category === 'budget');
    assert.equal(calls, 1);
  });
});

async function claudeHandler() { return (await T.imp('api/generate.js')).default; }
function stubFetch(fn) { globalThis.fetch = fn; }
const badClaude = () => stubFetch(async () => ({ ok: true, json: async () => ({ content: [{ text: 'nope' }], stop_reason: 'end_turn', usage: { input_tokens: 3000, output_tokens: 4000 } }), text: async () => '' }));

describe('generate endpoint: credits, limits, logging', () => {
  test('new plan costs 100 on a current plan and is refunded (and logged) when generation fails', async () => {
    addUser(db, 'u1', { plan: 'pro2', subscription_status: 'active', credits: 4500 }); badClaude();
    const res = mockRes(); await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-u1' }, body: { settings } }), res);
    assert.equal(res.code, 502); assert.equal(db.profile('u1').credits, 4500);
    const led = db.ledger('u1').map((l) => l.delta); assert.deepEqual(led, [-100, 100]);
    const row = db.table('api_usage').find((r) => r.user_id === 'u1'); assert.equal(row.kind, 'claude'); assert.equal(row.ok, false); assert.equal(row.calls, 2); assert.equal(row.output_tokens, 8000); assert.ok(row.est_cost_usd > 0);
  });
  test('legacy plan still pays 40', async () => {
    addUser(db, 'u2', { plan: 'pro', subscription_status: 'active', credits: 4200 }); badClaude();
    await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-u2' }, body: { settings } }), mockRes());
    assert.deepEqual(db.ledger('u2').map((l) => l.delta), [-40, 40]);
  });
  test('Lite cannot use detailed prompts', async () => {
    addUser(db, 'u3', { plan: 'lite', subscription_status: 'active', credits: 850 });
    const res = mockRes(); await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-u3' }, body: { settings: { ...settings, detail: 'detailed' } } }), res);
    assert.equal(res.code, 403); assert.equal(db.profile('u3').credits, 850);
  });
  test('free accounts are refused', async () => {
    addUser(db, 'u4', { plan: 'free', credits: 80 });
    const res = mockRes(); await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-u4' }, body: { settings } }), res); assert.equal(res.code, 402);
  });
  test('daily user limit blocks BEFORE any credits are spent', async () => {
    addUser(db, 'u5', { plan: 'studio2', subscription_status: 'active', credits: 10500 });
    db.table('api_usage').push({ user_id: 'u5', kind: 'claude', est_cost_usd: 44.9, created_at: new Date().toISOString() }); badClaude();
    const res = mockRes(); await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-u5' }, body: { settings } }), res);
    assert.equal(res.code, 429); assert.equal(res.body.code, 'LIMIT'); assert.equal(db.profile('u5').credits, 10500); assert.equal(db.ledger('u5').length, 0);
    assert.equal(db.table('api_usage').filter((r) => r.user_id === 'u5').length, 1, 'the refused request left no reservation behind');
  });
  test('global cap blocks everyone, and refused requests never take credits', async () => {
    addUser(db, 'u6', { plan: 'pro2', subscription_status: 'active', credits: 4500 });
    const exposure = db.rpc('credit_exposure').data; const over = 1.25 * exposure * usage.worstUsdPerCredit('claude') + 5;
    db.table('api_usage').push({ user_id: 'someone', kind: 'claude', est_cost_usd: over, created_at: new Date().toISOString() });
    const res = mockRes(); await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-u6' }, body: { settings } }), res);
    assert.equal(res.code, 503); assert.equal(db.profile('u6').credits, 4500);
    db.t.api_usage = [];
  });
  test('if the limits query is unavailable the product keeps working (logged)', async () => {
    addUser(db, 'u7', { plan: 'pro2', subscription_status: 'active', credits: 4500 }); db.failUsageRpc = true; badClaude();
    const res = mockRes(); await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-u7' }, body: { settings } }), res);
    assert.equal(res.code, 502); db.failUsageRpc = false;
  });
});

describe('render endpoint: rates, limits, cost tracking', () => {
  const setup = (id, plan, credits) => { addUser(db, id, { plan, subscription_status: 'active', credits }); db.table('projects').push({ id: 'p-' + id, user_id: id, settings, plan: { parts: [{ start: 0, end: 15, prompt: 'a prompt' }] } }); };
  const render = async (id, resolution) => { const res = mockRes(); await (await T.imp('api/render.js')).default(mockReq({ headers: { authorization: 'Bearer tok-' + id }, body: { projectId: 'p-' + id, part: 0, resolution } }), res); return res; };
  const hf = (fn) => stubFetch(async (url, init) => fn(String(url), init));
  const ok = (j) => ({ ok: true, text: async () => JSON.stringify(j), json: async () => j });

  test('480p 15s on a current plan = 375 credits; cost logged at the provider rate', async () => {
    setup('r1', 'pro2', 4500); hf(() => ok({ request_id: 'req-1' }));
    const res = await render('r1', '480p'); assert.equal(res.code, 200); assert.equal(db.profile('r1').credits, 4500 - 375);
    const row = db.table('api_usage').find((r) => r.user_id === 'r1'); assert.equal(row.kind, 'render'); assert.equal(row.units, 15); assert.equal(+row.est_cost_usd.toFixed(3), 1.77);
  });
  test('720p 15s on a current plan = 750 credits', async () => {
    setup('r2', 'studio2', 10500); hf(() => ok({ request_id: 'req-2' }));
    await render('r2', '720p'); assert.equal(db.profile('r2').credits, 10500 - 750);
    assert.equal(+db.table('api_usage').find((r) => r.user_id === 'r2').est_cost_usd.toFixed(3), 3.975);
  });
  test('legacy plan keeps 40 credits per second at 720p', async () => {
    setup('r3', 'pro', 4200); hf(() => ok({ request_id: 'req-3' }));
    await render('r3', '720p'); assert.equal(db.profile('r3').credits, 4200 - 600);
  });
  test('not enough credits: refused and nothing taken', async () => {
    setup('r4', 'lite', 300); hf(() => ok({ request_id: 'x' }));
    const res = await render('r4', '480p'); assert.equal(res.code, 402); assert.equal(db.profile('r4').credits, 300);
  });
  test('provider rejects the submit: credits returned, failure logged', async () => {
    setup('r5', 'pro2', 4500); hf(() => ({ ok: false, status: 500, text: async () => 'boom' }));
    const res = await render('r5', '480p'); assert.equal(res.code, 502); assert.equal(db.profile('r5').credits, 4500);
    const row = db.table('api_usage').find((r) => r.user_id === 'r5'); assert.equal(row.ok, false); assert.equal(row.est_cost_usd, 0);
  });
  test('daily per-user render limit blocks before spending', async () => {
    setup('r6', 'studio2', 10500); db.table('api_usage').push({ user_id: 'r6', kind: 'render', est_cost_usd: 79, created_at: new Date().toISOString() }); hf(() => ok({ request_id: 'x' }));
    const res = await render('r6', '720p'); assert.equal(res.code, 429); assert.equal(db.profile('r6').credits, 10500);
  });
  test('completed render stores any cost the provider reports', async () => {
    setup('r7', 'pro2', 4500); hf(() => ok({ request_id: 'req-7' })); const created = await render('r7', '480p'); const id = created.body.render.id;
    hf(() => ok({ status: 'completed', video: { url: 'https://v/1.mp4' }, cost_usd: 0.12 }));
    const res = mockRes(); await (await T.imp('api/render.js')).default(mockReq({ method: 'GET', headers: { authorization: 'Bearer tok-r7' }, query: { id } }), res);
    assert.equal(res.body.render.status, 'completed');
    const row = db.table('api_usage').find((r) => r.ref === id); assert.equal(row.ok, true); assert.deepEqual(row.meta.provider_reported, { cost_usd: 0.12 });
  });
});

describe('checkout', () => {
  const checkout = async (id, body) => { const res = mockRes(); await (await T.imp('api/checkout.js')).default(mockReq({ headers: { authorization: 'Bearer tok-' + id }, body }), res); return res; };
  test('new plan, monthly and yearly, uses the new price ids', async () => {
    addUser(db, 'c1'); fake.stripeCalls.length = 0;
    assert.equal((await checkout('c1', { plan: 'pro2', interval: 'month' })).code, 200); assert.equal(fake.stripeCalls[0].line_items[0].price, 'price_pro2_m');
    await checkout('c1', { plan: 'lite', interval: 'year' }); assert.equal(fake.stripeCalls[1].line_items[0].price, 'price_lite_y'); assert.equal(fake.stripeCalls[1].mode, 'subscription');
  });
  test('legacy plans cannot be bought by new customers', async () => {
    addUser(db, 'c2'); assert.equal((await checkout('c2', { plan: 'pro', interval: 'month' })).code, 400); assert.equal((await checkout('c2', { plan: 'free', interval: 'month' })).code, 400);
  });
  test('active subscribers are sent to the billing portal, not a second subscription', async () => {
    addUser(db, 'c3', { plan: 'pro', subscription_status: 'active' }); assert.equal((await checkout('c3', { plan: 'pro2', interval: 'month' })).code, 409);
  });
  test('top-ups still work for subscribers only', async () => {
    addUser(db, 'c4', { plan: 'lite', subscription_status: 'active' }); addUser(db, 'c5');
    assert.equal((await checkout('c4', { topup: 't600' })).code, 200); assert.equal((await checkout('c5', { topup: 't600' })).code, 403);
  });
});

describe('webhook: access, renewal, upgrade, idempotency', () => {
  const hook = async (event) => { const res = mockRes(); await (await T.imp('api/webhook.js')).default(rawReq(event), res); return res; };
  const sub = (id, user, price, status = 'active') => ({ id, customer: 'cus_' + user, status, metadata: { user_id: user }, items: { data: [{ price: { id: price } }] }, current_period_start: 1800000000, current_period_end: 1802600000 });
  let n = 0; const ev = (type, object) => ({ id: 'evt_' + ++n, type, data: { object } });

  test('new subscription grants the plan; first invoice grants the credits', async () => {
    addUser(db, 'w1'); const s = sub('sub_w1', 'w1', 'price_creator2_x'.replace('creator2_x', 'cr2_m')); fake.subs.sub_w1 = s;
    await hook(ev('customer.subscription.created', s)); assert.equal(db.profile('w1').plan, 'creator2'); assert.equal(db.profile('w1').billing_interval, 'month');
    await hook(ev('invoice.paid', { id: 'in_1', customer: 'cus_w1', subscription: 'sub_w1', billing_reason: 'subscription_create' })); assert.equal(db.profile('w1').credits, 2250);
  });
  test('monthly renewal refills (no rollover)', async () => {
    db.profile('w1').credits = 120;
    await hook(ev('invoice.paid', { id: 'in_2', customer: 'cus_w1', subscription: 'sub_w1', billing_reason: 'subscription_cycle' })); assert.equal(db.profile('w1').credits, 2250);
  });
  test('legacy subscriber renews with the OLD credits (nothing changes for them)', async () => {
    addUser(db, 'w2', { plan: 'pro', subscription_status: 'active', credits: 50, billing_interval: 'month' }); const s = sub('sub_w2', 'w2', 'price_1Udj3gHXLmWYiK454oSeR9qO'); fake.subs.sub_w2 = s;
    await hook(ev('customer.subscription.updated', s)); assert.equal(db.profile('w2').plan, 'pro');
    await hook(ev('invoice.paid', { id: 'in_3', customer: 'cus_w2', subscription: 'sub_w2', billing_reason: 'subscription_cycle' })); assert.equal(db.profile('w2').credits, 4200);
  });
  test('legacy -> new plan upgrade gives the extra credits right away', async () => {
    const s = sub('sub_w2', 'w2', 'price_st2_y'); await hook(ev('customer.subscription.updated', s));
    assert.equal(db.profile('w2').plan, 'studio2'); assert.equal(db.profile('w2').billing_interval, 'year'); assert.equal(db.profile('w2').credits, 4200 + (10500 - 4200));
  });
  test('cancelled subscription drops access', async () => {
    const s = sub('sub_w1', 'w1', 'price_cr2_m', 'canceled'); await hook(ev('customer.subscription.deleted', s)); assert.equal(db.profile('w1').plan, 'free');
  });
  test('the same event twice only counts once', async () => {
    addUser(db, 'w3'); const s = sub('sub_w3', 'w3', 'price_lite_m'); fake.subs.sub_w3 = s; await hook(ev('customer.subscription.created', s));
    const e = ev('invoice.paid', { id: 'in_9', customer: 'cus_w3', subscription: 'sub_w3', billing_reason: 'subscription_create' });
    await hook(e); db.profile('w3').credits -= 100; await hook(e); assert.equal(db.profile('w3').credits, 750); // 850 - 100, not refilled twice
  });
  test('top-up credits are added', async () => {
    addUser(db, 'w4', { plan: 'lite', subscription_status: 'active', credits: 10 }); fake.sessionLines.cs_1 = [{ price: { id: 'price_1UeXkGHXLmWYiK45k1LEvLjw' } }];
    await hook(ev('checkout.session.completed', { id: 'cs_1', mode: 'payment', payment_status: 'paid', metadata: { kind: 'topup', user_id: 'w4' } })); assert.equal(db.profile('w4').credits, 610);
  });
  test('bad signature is rejected', async () => {
    const res = mockRes(); const r = rawReq({ id: 'x', type: 'x' }); r.headers['stripe-signature'] = 'bad'; await (await T.imp('api/webhook.js')).default(r, res); assert.equal(res.code, 400);
  });
});

describe('yearly plans refill monthly (lazy refill)', () => {
  test('a yearly new-plan subscriber gets that plan\'s credits after a month', async () => {
    const { maybeRefill } = await T.imp('lib/credits.js');
    const start = new Date(Date.now() - 32 * 864e5).toISOString(), end = new Date(Date.now() + 300 * 864e5).toISOString();
    addUser(db, 'y1', { plan: 'studio2', subscription_status: 'active', billing_interval: 'year', credits: 5, credits_period_start: start, current_period_end: end });
    const p = await maybeRefill(db.client(), 'y1', db.profile('y1')); assert.equal(p.credits, 10500);
  });
});

describe('public config and account endpoints', () => {
  test('config lists the four plans, badges, 15%, video estimates; legacy flagged', async () => {
    const res = mockRes(); (await T.imp('api/config.js')).default(mockReq({ method: 'GET' }), res); const b = res.body;
    assert.deepEqual(b.order, ['lite', 'creator2', 'pro2', 'studio2']); assert.equal(b.annualDiscount, 0.15);
    assert.deepEqual(b.order.map((k) => b.plans[k].videos30), [1, 3, 6, 14]); assert.equal(b.plans.pro2.badge, 'Most Popular'); assert.equal(b.plans.studio2.badge, 'Best Value');
    assert.equal(b.plans.pro.legacy, true); assert.equal(b.plans.pro2.purchasable.month, true); assert.equal(b.costs.plan, 100);
  });
  test('me returns the right rates for legacy and current subscribers', async () => {
    addUser(db, 'm1', { plan: 'pro', subscription_status: 'active', credits: 1 }); addUser(db, 'm2', { plan: 'pro2', subscription_status: 'active', credits: 1 });
    const get = async (id) => { const res = mockRes(); await (await T.imp('api/me.js')).default(mockReq({ method: 'GET', headers: { authorization: 'Bearer tok-' + id } }), res); return res.body; };
    const a = await get('m1'), b = await get('m2'); assert.equal(a.costs.plan, 40); assert.equal(a.legacy, true); assert.equal(b.costs.plan, 100); assert.equal(b.costs.renderPerSecond['720p'], 50); assert.equal(b.creditsMax, 4500);
  });
});

describe('stripe setup script', () => {
  const fakeStripe = () => { const prices = []; return { prices: { list: async ({ lookup_keys }) => ({ data: prices.filter((p) => p.lookup_key === lookup_keys[0]).map((p) => ({ ...p, product: p.product })) }), create: async (a) => { const p = { id: 'price_' + (prices.length + 1), ...a }; prices.push(p); return p; } }, products: { create: async () => ({ id: 'prod_' + Math.random().toString(36).slice(2, 6) }) }, _p: prices }; };
  test('dry run creates nothing; apply creates 8 prices at the right amounts; second run creates nothing new', async () => {
    const { ensurePrices } = await T.imp('scripts/stripe-setup.mjs'); const s = fakeStripe(); const quiet = () => {};
    await ensurePrices(s, { apply: false, log: quiet }); assert.equal(s._p.length, 0);
    const env = await ensurePrices(s, { apply: true, log: quiet }); assert.equal(s._p.length, 8);
    assert.deepEqual(s._p.filter((p) => p.recurring.interval === 'month').map((p) => p.unit_amount), [999, 2999, 5999, 12999]);
    assert.deepEqual(s._p.filter((p) => p.recurring.interval === 'year').map((p) => p.unit_amount), [10190, 30590, 61190, 132590]);
    assert.ok(env.STRIPE_PRICE_PRO2_MONTH); await ensurePrices(s, { apply: true, log: quiet }); assert.equal(s._p.length, 8);
  });
});


// ------------------------------------------------------------------------------------------------------
describe('limits never block legitimate use of purchased credits', () => {
  const kinds = ['render', 'claude'];
  test('per-user daily caps exceed the cost of spending a whole month of any plan (and the biggest top-up)', () => {
    const L = usage.limits(), R = usage.renderRates();
    for (const k of Object.keys(PLANS).filter((x) => x !== 'free')) {
      const c = PLANS[k].credits + 3800; // plan allowance plus the largest top-up pack
      const worstRender = c * Math.max(R['480p'] / plans.costsFor(k).renderPerSecond['480p'], R['720p'] / plans.costsFor(k).renderPerSecond['720p']);
      assert.ok(worstRender <= L.render.user, `${k}: a full month of 720p rendering costs $${worstRender.toFixed(2)} but the daily user cap is $${L.render.user}`);
    }
    const studioPlanningWorst = PLANS.studio2.credits / COSTS.plan * 0.4; // every credit on worst-case plans
    assert.ok(studioPlanningWorst <= L.claude.user, `studio planning worst case $${studioPlanningWorst} vs cap $${L.claude.user}`);
  });
  test('global caps always fit every outstanding credit being used today', () => {
    for (const k of kinds) {
      const exposure = 2_000_000; // e.g. a few hundred subscribers
      const everythingToday = exposure * usage.worstUsdPerCredit(k);
      assert.equal(usage.decide(k, { exposureCredits: exposure, globalDay: everythingToday, globalMonth: everythingToday, userDay: 0 }).ok, true);
      assert.equal(usage.decide(k, { exposureCredits: exposure, globalDay: everythingToday * 1.3, globalMonth: 0, userDay: 0 }).ok, false); // more than all credits could cost: something is wrong
    }
  });
  test('small floors apply while there are few customers', () => {
    assert.equal(usage.decide('render', { exposureCredits: 0, globalDay: 199, globalMonth: 0, userDay: 0 }).ok, true);
    assert.equal(usage.decide('render', { exposureCredits: 0, globalDay: 201, globalMonth: 0, userDay: 0 }).ok, false);
  });
  test('a Studio customer can render their ENTIRE monthly allowance at 720p in one day', async () => {
    addUser(db, 'f1', { plan: 'studio2', subscription_status: 'active', credits: 10500 });
    db.table('projects').push({ id: 'p-f1', user_id: 'f1', settings, plan: { parts: [{ start: 0, end: 15, prompt: 'p' }] } }); let n = 0;
    stubFetch(async () => ({ ok: true, text: async () => JSON.stringify({ request_id: 'f' + ++n }) }));
    for (let i = 0; i < 14; i++) {
      const res = mockRes(); await (await T.imp('api/render.js')).default(mockReq({ headers: { authorization: 'Bearer tok-f1' }, body: { projectId: 'p-f1', part: 0, resolution: '720p' } }), res);
      assert.equal(res.code, 200, `render ${i + 1} was refused: ${JSON.stringify(res.body)}`);
      db.table('renders').forEach((r) => { if (r.user_id === 'f1') r.status = 'completed'; }); // finished, so the 3-at-a-time rule is not in play
    }
    assert.equal(db.profile('f1').credits, 0);
  });
  test('when the limits query is down, paying customers are not blocked', async () => {
    addUser(db, 'f2', { plan: 'pro2', subscription_status: 'active', credits: 4500 }); db.table('projects').push({ id: 'p-f2', user_id: 'f2', settings, plan: { parts: [{ start: 0, end: 15, prompt: 'p' }] } });
    db.failUsageRpc = true; stubFetch(async () => ({ ok: true, text: async () => JSON.stringify({ request_id: 'q' }) }));
    const res = mockRes(); await (await T.imp('api/render.js')).default(mockReq({ headers: { authorization: 'Bearer tok-f2' }, body: { projectId: 'p-f2', part: 0, resolution: '480p' } }), res);
    db.failUsageRpc = false; assert.equal(res.code, 200);
  });
});

describe('concurrent requests cannot bypass credits or limits', () => {
  const mk = (id, plan, credits) => { addUser(db, id, { plan, subscription_status: 'active', credits }); db.table('projects').push({ id: 'p-' + id, user_id: id, settings, plan: { parts: [{ start: 0, end: 15, prompt: 'p' }] } }); };
  const fire = (id, n, resolution = '480p') => Promise.all(Array.from({ length: n }, async () => { const res = mockRes(); await (await T.imp('api/render.js')).default(mockReq({ headers: { authorization: 'Bearer tok-' + id }, body: { projectId: 'p-' + id, part: 0, resolution } }), res); return res.code; }));
  const providerCalls = () => { let c = 0; stubFetch(async () => ({ ok: true, text: async () => JSON.stringify({ request_id: 'c' + ++c }) })); return () => c; };

  test('10 simultaneous renders with credit for only 2: exactly 2 start, 2 x 375 credits taken, provider called twice', async () => {
    mk('k1', 'lite', 850); const calls = providerCalls(); const codes = await fire('k1', 10);
    assert.equal(codes.filter((c) => c === 200).length, 2); assert.equal(db.profile('k1').credits, 850 - 750); assert.equal(calls(), 2);
    assert.ok(codes.every((c) => [200, 402, 429].includes(c)));
  });
  test('8 simultaneous renders cannot exceed the 3 allowed at once; extras are fully refunded and never reach the provider', async () => {
    mk('k2', 'studio2', 10500); const calls = providerCalls(); const codes = await fire('k2', 8); const ok = codes.filter((c) => c === 200).length;
    assert.ok(ok >= 1 && ok <= 3, 'accepted ' + ok); assert.equal(db.profile('k2').credits, 10500 - ok * 375); assert.equal(calls(), ok);
    assert.equal(db.table('renders').filter((r) => r.user_id === 'k2' && ['queued', 'in_progress'].includes(r.status)).length, ok);
  });
  test('8 simultaneous renders against a spending cap never exceed it (and nothing is charged for refused ones)', async () => {
    mk('k3', 'studio2', 10500); process.env.LIMIT_RENDER_USER_DAILY_USD = '4'; const calls = providerCalls();
    try { const codes = await fire('k3', 8); const ok = codes.filter((c) => c === 200).length;
      assert.ok(ok <= 2, 'accepted ' + ok + ' but $4 only fits two $1.77 renders'); assert.equal(db.profile('k3').credits, 10500 - ok * 375); assert.equal(calls(), ok);
      const rows = db.table('api_usage').filter((r) => r.user_id === 'k3'); assert.equal(rows.length, ok, 'refused requests leave no reservation behind');
      assert.ok(rows.reduce((t, r) => t + r.est_cost_usd, 0) <= 4);
    } finally { delete process.env.LIMIT_RENDER_USER_DAILY_USD; }
  });
  test('simultaneous plan requests against a spending cap: cap respected and every failed generation is refunded exactly once', async () => {
    addUser(db, 'k4', { plan: 'pro2', subscription_status: 'active', credits: 4500 }); badClaude(); process.env.LIMIT_CLAUDE_USER_DAILY_USD = '0.5';
    try { const codes = await Promise.all(Array.from({ length: 6 }, async () => { const res = mockRes(); await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-k4' }, body: { settings } }), res); return res.code; }));
      assert.ok(codes.filter((c) => c === 502).length <= 1, JSON.stringify(codes)); assert.ok(codes.every((c) => c === 502 || c === 429));
      assert.equal(db.profile('k4').credits, 4500); const led = db.ledger('k4'); assert.equal(led.reduce((t, l) => t + l.delta, 0), 0);
    } finally { delete process.env.LIMIT_CLAUDE_USER_DAILY_USD; }
  });
  test('simultaneous plan requests with credit for only 3: never overdrawn', async () => {
    addUser(db, 'k5', { plan: 'lite', subscription_status: 'active', credits: 300 }); badClaude();
    const codes = await Promise.all(Array.from({ length: 10 }, async () => { const res = mockRes(); await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-k5' }, body: { settings } }), res); return res.code; }));
    assert.ok(db.profile('k5').credits >= 0); assert.equal(db.profile('k5').credits, 300); assert.ok(codes.filter((c) => c === 402).length >= 7, JSON.stringify(codes));
  });
});

describe('secrets stay secret', () => {
  test('no key-like strings in the repository', () => {
    const { execFileSync } = child;
    const files = execFileSync('git', ['ls-files'], { cwd: root }).toString().split('\n').filter((f) => f && !/\.(png|jpg|ico)$/.test(f));
    const bad = [/sk_(live|test)_[A-Za-z0-9]{16,}/, /rk_(live|test)_[A-Za-z0-9]{16,}/, /whsec_[A-Za-z0-9]{16,}/, /sk-ant-[A-Za-z0-9_-]{16,}/, /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{32,}/, /console\.\w+\([^)]*process\.env\.\w*(KEY|SECRET|TOKEN)/];
    for (const f of files) { if (f.startsWith('test/')) continue; const txt = fs.readFileSync(path.join(root, f), 'utf8'); for (const re of bad) assert.doesNotMatch(txt, re, `${f} matches ${re}`); }
  });
  test('public endpoints and error responses never contain a secret, and neither do logs', async () => {
    const logs = []; const orig = { ...console }; for (const m of ['log', 'warn', 'error', 'info']) console[m] = (...a) => logs.push(a.map(String).join(' '));
    const bodies = [];
    try {
      const cfg = mockRes(); (await T.imp('api/config.js')).default(mockReq({ method: 'GET' }), cfg); bodies.push(cfg.body);
      addUser(db, 's1', { plan: 'pro2', subscription_status: 'active', credits: 4500 }); db.table('projects').push({ id: 'p-s1', user_id: 's1', settings, plan: { parts: [{ start: 0, end: 15, prompt: 'p' }] } });
      stubFetch(async (url, init) => { if (String(url).includes('higgsfield')) assert.match(init.headers.Authorization, /^Key DO_NOT_LEAK_hf:/); return { ok: false, status: 401, text: async () => 'unauthorized' }; });
      const r = mockRes(); await (await T.imp('api/render.js')).default(mockReq({ headers: { authorization: 'Bearer tok-s1' }, body: { projectId: 'p-s1', part: 0, resolution: '480p' } }), r); bodies.push(r.body);
      badClaude(); const g = mockRes(); await (await claudeHandler())(mockReq({ headers: { authorization: 'Bearer tok-s1' }, body: { settings } }), g); bodies.push(g.body);
      const m = mockRes(); await (await T.imp('api/me.js')).default(mockReq({ method: 'GET', headers: { authorization: 'Bearer tok-s1' } }), m); bodies.push(m.body);
    } finally { Object.assign(console, orig); }
    assert.doesNotMatch(JSON.stringify(bodies), /DO_NOT_LEAK/); assert.doesNotMatch(logs.join('\n'), /DO_NOT_LEAK/);
    assert.doesNotMatch(JSON.stringify(db.table('api_usage')), /DO_NOT_LEAK/);
  });
});

describe('Lite plan: one complete 30-second video', () => {
  test('850 credits = plan (100) + two 15 s renders at 480p (750)', () => {
    assert.equal(PLANS.lite.credits, COSTS.plan + 2 * 15 * COSTS.renderPerSecond['480p']);
  });
  test('a Lite subscriber can really plan and render it, and ends with 0 credits', async () => {
    addUser(db, 'L1', { plan: 'lite', subscription_status: 'active', credits: 850 }); db.table('projects').push({ id: 'p-L1', user_id: 'L1', settings, plan: { parts: [{ start: 0, end: 15, prompt: 'a' }, { start: 15, end: 30, prompt: 'b' }] } });
    const spend = db.rpc('spend_credits', { p_user: 'L1', p_cost: COSTS.plan, p_reason: 'new_plan' }); assert.equal(spend.data, 750);
    let n = 0; stubFetch(async () => ({ ok: true, text: async () => JSON.stringify({ request_id: 'l' + ++n }) }));
    for (const part of [0, 1]) { const res = mockRes(); await (await T.imp('api/render.js')).default(mockReq({ headers: { authorization: 'Bearer tok-L1' }, body: { projectId: 'p-L1', part, resolution: '480p' } }), res); assert.equal(res.code, 200); }
    assert.equal(db.profile('L1').credits, 0);
  });
});
