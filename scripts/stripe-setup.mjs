// Creates the four current plans in Stripe (monthly + yearly prices) and prints the env vars to set in Vercel.
// Idempotent: prices are found by lookup_key, so running it twice never creates duplicates.
//
//   STRIPE_SECRET_KEY=sk_live_... node scripts/stripe-setup.mjs            # dry run, creates nothing
//   STRIPE_SECRET_KEY=sk_live_... node scripts/stripe-setup.mjs --apply    # creates products and prices
//
// Existing products, prices and subscriptions are never modified or archived.
import { PLANS, PLAN_ORDER } from '../lib/plans.js';

export const envName = (key, interval) => `STRIPE_PRICE_${key.toUpperCase()}_${interval === 'year' ? 'YEAR' : 'MONTH'}`;
export const lookupKey = (key, interval) => `evidix_${key}_${interval}_v2`;
const cents = (usd) => Math.round(usd * 100);

export async function ensurePrices(stripe, { apply = false, log = console.log } = {}) {
  const out = {};
  for (const key of PLAN_ORDER) {
    const p = PLANS[key];
    let productId = null;
    for (const interval of ['month', 'year']) {
      const lk = lookupKey(key, interval);
      const amount = cents(interval === 'year' ? p.annualPrice : p.price);
      const found = await stripe.prices.list({ lookup_keys: [lk], limit: 1, expand: ['data.product'] });
      if (found.data[0]) {
        const ex = found.data[0];
        if (ex.unit_amount !== amount) throw new Error(`${lk} exists with ${ex.unit_amount} cents but the plan says ${amount}. Fix by hand; this script never edits prices.`);
        out[envName(key, interval)] = ex.id; productId = typeof ex.product === 'string' ? ex.product : ex.product.id;
        log(`found    ${lk}  ${ex.id}`); continue;
      }
      if (!apply) { out[envName(key, interval)] = '(would create)'; log(`would create ${lk}  $${amount / 100}/${interval}`); continue; }
      if (!productId) productId = (await stripe.products.create({ name: `Evidix AI ${p.name}`, description: `${p.credits.toLocaleString()} credits per month`, metadata: { evidix_plan: key } })).id;
      const price = await stripe.prices.create({ product: productId, currency: 'usd', unit_amount: amount, recurring: { interval }, lookup_key: lk, metadata: { evidix_plan: key, credits: String(p.credits) } });
      out[envName(key, interval)] = price.id; log(`created  ${lk}  ${price.id}`);
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file://').href) {
  const { default: Stripe } = await import('stripe');
  if (!process.env.STRIPE_SECRET_KEY) { console.error('Set STRIPE_SECRET_KEY first.'); process.exit(1); }
  const apply = process.argv.includes('--apply');
  console.log(apply ? 'APPLYING to Stripe' : 'DRY RUN (add --apply to create)');
  const env = await ensurePrices(new Stripe(process.env.STRIPE_SECRET_KEY), { apply });
  console.log('\nSet these in Vercel (Production):');
  for (const [k, v] of Object.entries(env)) console.log(`${k}=${v}`);
}
