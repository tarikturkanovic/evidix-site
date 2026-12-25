// Single source of truth for plans, credits and prices.
//
// Plan KEYS are what the database stores in profiles.plan. The four current plans use new keys
// (lite, creator2, pro2, studio2). The previous Creator / Pro / Studio plans keep their original keys
// (creator, pro, studio), are flagged `legacy`, and stay fully functional for existing subscribers:
// same monthly credits, same Stripe price IDs, same credit rates. They are hidden from new sign-ups.
//
// Stripe price IDs for the current plans come from environment variables (set them after running
// scripts/stripe-setup.mjs). A plan whose price ID is missing is simply "not available yet" and cannot be bought.

export const RENDER = { perSecond: { '480p': 25, '720p': 50 }, minSeconds: 4, maxSeconds: 15, maxActive: 3 };
export const COSTS = { plan: 100, fix: 15, improve: 100, scene: 40, renderPerSecond: RENDER.perSecond };

// Rates that existing (legacy) subscribers keep paying.
export const LEGACY_COSTS = { plan: 40, fix: 15, improve: 40, scene: 15, renderPerSecond: { '480p': 25, '720p': 40 } };

export const ANNUAL_DISCOUNT = 0.15;
const annual = (price) => Math.round(price * 12 * (1 - ANNUAL_DISCOUNT) * 10) / 10; // e.g. 9.99 -> 101.9

const env = (k) => process.env[k] || null;

export const PLANS = {
  free: { name: 'Free', price: 0, credits: 80, detail: ['standard'], prices: { month: null, year: null }, legacy: true },

  // ---- current plans ----
  lite: { name: 'Lite', price: 9.99, credits: 850, detail: ['standard'],
    prices: { month: env('STRIPE_PRICE_LITE_MONTH'), year: env('STRIPE_PRICE_LITE_YEAR') } },
  creator2: { name: 'Creator', price: 29.99, credits: 2250, detail: ['standard', 'detailed'],
    prices: { month: env('STRIPE_PRICE_CREATOR2_MONTH'), year: env('STRIPE_PRICE_CREATOR2_YEAR') } },
  pro2: { name: 'Pro', price: 59.99, credits: 4500, detail: ['standard', 'detailed', 'advanced'],
    prices: { month: env('STRIPE_PRICE_PRO2_MONTH'), year: env('STRIPE_PRICE_PRO2_YEAR') } },
  studio2: { name: 'Studio', price: 129.99, credits: 10500, detail: ['standard', 'detailed', 'advanced'],
    prices: { month: env('STRIPE_PRICE_STUDIO2_MONTH'), year: env('STRIPE_PRICE_STUDIO2_YEAR') } },

  // ---- legacy plans: existing subscribers only (price IDs are the ones already live in Stripe) ----
  creator: { name: 'Creator', price: 39, credits: 2000, detail: ['standard', 'detailed'], legacy: true, annualPrice: 374.4,
    prices: { month: 'price_1Udj35HXLmWYiK45wdZk3dYe', year: 'price_1UeXiSHXLmWYiK457Gbu8MmF' } },
  pro: { name: 'Pro', price: 79, credits: 4200, detail: ['standard', 'detailed', 'advanced'], legacy: true, annualPrice: 758.4,
    prices: { month: 'price_1Udj3gHXLmWYiK454oSeR9qO', year: 'price_1UeXj8HXLmWYiK45RfM5164D' } },
  studio: { name: 'Studio', price: 149, credits: 8000, detail: ['standard', 'detailed', 'advanced'], legacy: true, annualPrice: 1430.4,
    prices: { month: 'price_1UeXjcHXLmWYiK45ucHHJAkM', year: 'price_1UeXjrHXLmWYiK45EDNbdjdO' } },
};
for (const p of Object.values(PLANS)) if (p.annualPrice == null) p.annualPrice = annual(p.price);

// What the pricing UI shows, in order, and the badges.
export const PLAN_ORDER = ['lite', 'creator2', 'pro2', 'studio2'];
export const BADGES = { pro2: 'Most Popular', studio2: 'Best Value' };

// Credits -> whole 30-second videos at 480p. This is an upper bound: it assumes every credit goes to 480p rendering.
export const videoAllowance = (credits, seconds = 30) => Math.floor(credits / (RENDER.perSecond['480p'] * seconds));

// Legacy subscribers keep their original credit rates; everyone else pays the current ones.
export const costsFor = (planKey) => (PLANS[planKey]?.legacy ? LEGACY_COSTS : COSTS);
export const isPaidKey = (key) => !!PLANS[key] && key !== 'free';

// One-time credit packs, for active subscribers only.
export const TOPUPS = {
  t600: { credits: 600, price: 15, stripePriceId: 'price_1UeXkGHXLmWYiK45k1LEvLjw' },
  t1700: { credits: 1700, price: 39, stripePriceId: 'price_1UeXkbHXLmWYiK45mXimJt93' },
  t3800: { credits: 3800, price: 79, stripePriceId: 'price_1UeXkmHXLmWYiK45Sj5WQSA9' },
};

export function planFromPriceId(priceId) {
  for (const [key, p] of Object.entries(PLANS)) if (priceId && (p.prices.month === priceId || p.prices.year === priceId)) return key;
  return null;
}
export function intervalFromPriceId(priceId) {
  for (const p of Object.values(PLANS)) { if (priceId && p.prices.month === priceId) return 'month'; if (priceId && p.prices.year === priceId) return 'year'; }
  return null;
}
export function topupFromPriceId(priceId) {
  for (const [id, t] of Object.entries(TOPUPS)) if (priceId && t.stripePriceId === priceId) return { id, ...t };
  return null;
}
