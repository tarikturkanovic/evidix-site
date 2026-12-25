# Pricing v2: step-by-step deployment guide

**Status: built and tested. NOT deployed.** Nothing here has touched Stripe, Supabase or Vercel.
Do the steps in order. Each phase has a "stop if" line: if it is true, do not continue.

Plans: Lite $9.99 (850 credits) · Creator $29.99 (2,250) · Pro $59.99 (4,500, Most Popular) · Studio $129.99 (10,500, Best Value) · yearly 15% off.
Rates: 480p 25 credits/s · 720p 50 credits/s · new project plan or improve 100 · scene regeneration 40 · Fix My Prompt 15.
Existing Creator ($39), Pro ($79) and Studio ($149) subscribers stay on hidden **legacy plans** with their old price, credits and rates (plan 40, scene 15, 720p 40/s).

**Keys:** never paste an API key into chat, a commit or a ticket. Set keys only in the Vercel, Stripe and Supabase dashboards (or as a one-off environment variable in your own terminal). The repo contains none, and the tests fail if a key-like string is ever committed. If a key is ever exposed, rotate it.

---

## Phase 0. Read-only checks (10 minutes, nothing changes)

1. **Credit functions are safe under simultaneous requests.** In Supabase, open SQL editor, paste `supabase/verify_credit_functions.sql`, run it, and check that `looks_atomic_spend` is `true` for `spend_credits`. If it is `false` or you are unsure, send me the `definition` text (it contains no secrets) and I will write a safe replacement. **Stop if** it is not atomic: two simultaneous requests could overdraw credits.
2. **Which Higgsfield account the site bills.** The site uses the Higgsfield **API** (key in Vercel `HIGGSFIELD_API_KEY`), which draws on a prepaid US-dollar balance in the API console (console.higgsfield.ai). Website plan credits cannot pay for it. Find who owns that console login (the email that created the key). **Stop if** nobody can log in: create a new API key under an account you control, put it into Vercel, and fund the balance (minimum $5).
3. **Anthropic spend cap.** Your own $20 monthly cap will stop plan generation for paying customers. Raise it in the Anthropic console before launch.
4. **Run the tests locally:** `npm test` (which runs `node --test test/pricing.test.mjs`, no install needed) must show all passing.

## Phase 1. Build the safe test environment

Goal: real Stripe checkout and a real video render, without touching live customers or live money.

1. **Stripe test mode.** In the Stripe dashboard switch to **Test mode**. Then in your own terminal, with the *test* secret key as an environment variable, run `node scripts/stripe-setup.mjs` (dry run) and then `node scripts/stripe-setup.mjs --apply`. Copy the 8 printed `STRIPE_PRICE_...` lines. Test mode has its own prices, so these differ from the live ones.
2. **Supabase for testing (recommended: a separate project).** Create a free Supabase project named `evidix-staging`. From your live project take a schema-only copy with the Supabase CLI (`supabase db dump --schema public -f schema.sql`) and run that file in the staging SQL editor, then run `supabase/migrations/20261223_pricing_v2_and_usage.sql`. In staging Authentication settings add the preview URL to the allowed redirect URLs. *Cheaper alternative:* use the live Supabase with one dedicated test account. That works because the migration is additive and test checkouts only ever change that one account, but the preview code then writes to the live database, so prefer staging.
3. **Vercel preview.** Push branch `pricing-v2` (or apply the patch to a new branch). Vercel builds a **Preview** deployment. In the project's Environment Variables add these for the **Preview** environment only (never Production): `STRIPE_SECRET_KEY` (test), `STRIPE_WEBHOOK_SECRET` (from step 4), the 8 test `STRIPE_PRICE_*` values, `SITE_URL` (the preview URL), `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (staging project), `ANTHROPIC_API_KEY`, `HIGGSFIELD_API_KEY`. Redeploy so they apply.
4. **Stripe webhook for the preview.** In Stripe (test mode) add an endpoint `https://<preview-url>/api/webhook` with events `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `checkout.session.completed`. Copy its signing secret into the Preview `STRIPE_WEBHOOK_SECRET`. Vercel's preview protection will block Stripe: either turn on "Protection Bypass for Automation" and add `?x-vercel-protection-bypass=<secret>` to the endpoint URL, or disable preview protection for this project while testing.
5. **Stripe customer portal (test mode).** Settings, Billing, Customer portal: allow switching between the four new plans and cancelling.
6. Optional hard stop while testing: set `LIMIT_RENDER_DAILY_USD=5` and `LIMIT_CLAUDE_DAILY_USD=3` in Preview.

**Stop if** the preview cannot sign in or the webhook shows failures in Stripe.

## Phase 2. Test script (tick every line)

Use Stripe test cards: success `4242 4242 4242 4242`; payment fails `4000 0000 0000 0341`.

| # | Do | Expect |
|---|----|--------|
| 1 | Create a test account on the preview. Open Subscription. | Four plans, **Monthly selected by default**, Pro "Most Popular", Studio "Best Value", estimates read "Up to 1 × 30-sec video", "Up to 3 × 30-sec videos" and so on. |
| 2 | Buy **Lite monthly** with the success card. | Within seconds: plan Lite, **850 credits**. Stripe shows one active subscription. |
| 3 | Make a 30-second plan. | 100 credits taken (750 left). A plan appears. |
| 4 | Render both 15-second parts at 480p. | 375 credits each, 0 left, two videos. Plan + render = exactly Lite's 850. |
| 5 | Try one more render. | Refused with a "not enough credits" message, nothing taken. |
| 6 | Buy a top-up pack. | Credits added. |
| 7 | In the portal switch Lite to Pro. | Plan Pro, extra credits added on top of the balance. |
| 8 | In Stripe use a **test clock** to advance the subscription one month. | `invoice.paid` fires, credits reset to the plan amount (no rollover). |
| 9 | Test yearly: new account, buy Creator **yearly**. | Charged once ($305.90), credits 2,250, and the monthly credit refill works after advancing the test clock one month. |
| 10 | Pay with the failing card on a new account. | No plan, no credits. |
| 11 | Cancel in the portal. | Access continues to period end, then plan returns to none. |
| 12 | Render a deliberately bad prompt (or stop the provider key) so the provider rejects it. | Credits are returned automatically. |
| 13 | Click **Render** in 5 browser tabs at the same moment (Pro account, enough credits). | At most 3 start; the others are refused and fully refunded; credits match exactly the number that started. |
| 14 | In Preview set `LIMIT_RENDER_USER_DAILY_USD=0.1`, redeploy, render. | Refused with "daily usage limit", nothing charged. Unset it afterwards. |
| 15 | Existing-customer check: the unit tests cover legacy plans. On **live** before launch, run `select plan, count(*), sum(credits) from profiles group by 1;` and save the result for Phase 4. | Baseline recorded. |

## Phase 3. Verify real API billing (this is the money check)

The profitability numbers rely on Higgsfield list prices (about $0.118 per second at 480p and $0.265 at 720p) that I could not confirm against your own billing.

1. In the Higgsfield API console note the balance (or ask whoever owns it). Make one **5-second 480p** render and one **5-second 720p** render with the real key.
2. Note the balance again. Expected: 480p about $0.59, 720p about $1.33. Also run in Supabase:
   `select ref, units, est_cost_usd, meta->'provider_reported' from api_usage where kind='render' order by created_at desc limit 5;`
   (if Higgsfield returns a cost field it shows up in `provider_reported`).
3. Compute dollars per second = balance drop ÷ 5.
4. **Go / no-go.** Go if 480p is at most about $0.13 per second and 720p at most about $0.29. Otherwise set `HF_USD_PER_SEC_480P` and `HF_USD_PER_SEC_720P` to the real figures and run `npm test`; the profitability tests fail if any plan stops clearing its margin, and then we adjust credits or prices before launch.
5. For Claude costs run a few plans, then `select action, calls, input_tokens, output_tokens, est_cost_usd from api_usage where kind='claude' order by created_at desc limit 10;`. A normal 30-second plan should be about $0.10 to $0.30. Compare the totals with the Anthropic console.

## Phase 4. Production rollout (only after Phases 0 to 3 pass)

1. **Supabase (live):** run `supabase/migrations/20261223_pricing_v2_and_usage.sql`. It is additive and changes no existing row. Re-run the baseline query from test 15: counts and credit sums must be identical.
2. **Stripe (live mode):** `node scripts/stripe-setup.mjs` (dry run), then `--apply`, using the live secret key from your own terminal. It creates 4 products and 8 prices and never edits existing ones. Add the new prices to the live customer portal so legacy subscribers can switch if they want.
3. **Vercel (Production env):** add the 8 live `STRIPE_PRICE_*` variables. Keep the limit defaults, or set them (see below).
4. **Deploy:** merge `pricing-v2` to `main` (Vercel deploys automatically).
5. **Smoke test with real money:** buy Lite monthly with a real card, confirm plan + 850 credits, do one 4-second 480p render, then refund the charge and cancel in Stripe. Check `usage_daily`.
6. **Legacy check:** log in as, or look up, an existing Pro subscriber: plan still "Pro" (legacy), same credits, `GET /api/me` shows `legacy: true` and costs `plan: 40`.
7. Announce when satisfied.

## Spending limits (all optional; defaults shown)

Caps are USD of estimated provider cost and are always **at least** what the credits customers hold could ever cost, so paying customers are not refused for credits they own. They only trip if something is wrong (a bug, a stolen card, a script burst).
`LIMIT_CLAUDE_DAILY_USD` 30 · `LIMIT_RENDER_DAILY_USD` 200 (floors; real caps rise with outstanding credits) · `LIMIT_CLAUDE_USER_DAILY_USD` 45 · `LIMIT_RENDER_USER_DAILY_USD` 80 · monthly floors `LIMIT_CLAUDE_MONTHLY_USD` 400, `LIMIT_RENDER_MONTHLY_USD` 3000 · `REQUEST_BUDGET_USD` 1.00 and `REQUEST_MAX_CALLS` 12 per request.
When a request is refused the log line starts with `[LIMIT]`: search for it in Vercel logs and treat it as an alert.

## Monitoring after launch
- Daily: `select * from usage_daily order by day desc limit 14;`
- Vercel logs: search `[LIMIT]` and `[usage]`.
- Higgsfield API balance: top up before it reaches zero (balance funds expire after a year).
- Stripe: failed payments and disputes.

## Rollback
- **Before any customer buys a new plan:** redeploy the previous Vercel deployment. The migration is additive and can stay.
- **After a customer has bought a new plan:** do not roll back the code. The old code does not know the new price IDs and would treat those customers as having no plan. Fix forward instead.
- Archiving the new Stripe prices stops new purchases without touching existing subscribers.
