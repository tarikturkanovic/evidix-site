-- Pricing v2 + API cost tracking. Run this in the Supabase SQL editor BEFORE deploying the new code.
-- Safe to run more than once. It changes no existing rows, plans or credit balances.

-- 1) Allow the new plan keys in profiles.plan. Existing values (free, creator, pro, studio) stay valid.
do $$
declare c text;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.profiles'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%plan%' and pg_get_constraintdef(oid) ilike '%free%'
  loop
    execute format('alter table public.profiles drop constraint %I', c);
  end loop;
end $$;
alter table public.profiles add constraint profiles_plan_check
  check (plan in ('free','creator','pro','studio','lite','creator2','pro2','studio2'));

-- 2) One row per Claude request and per render, with tokens and estimated provider cost.
create table if not exists public.api_usage (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  user_id uuid references auth.users(id) on delete set null,
  kind text not null check (kind in ('claude','render')),
  provider text not null,
  model text,
  action text,                         -- new_plan | regenerate | fix_prompt | render
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  calls int not null default 0,
  units numeric,                       -- seconds of video for renders
  est_cost_usd numeric(12,5) not null default 0,
  ok boolean,                          -- null = still running
  ref text,                            -- project id (claude) or render id (render)
  meta jsonb
);
create index if not exists api_usage_kind_time on public.api_usage (kind, created_at desc);
create index if not exists api_usage_user_time on public.api_usage (user_id, kind, created_at desc);
create unique index if not exists api_usage_render_ref on public.api_usage (ref) where kind = 'render';
alter table public.api_usage enable row level security;   -- no policies: only the server (service role) can read or write

-- 3) Spend over a window, used by the server's spending limits.
create or replace function public.usage_spend(p_kind text, p_since timestamptz, p_user uuid default null)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce(sum(est_cost_usd), 0) from api_usage
  where kind = p_kind and created_at >= p_since and (p_user is null or user_id = p_user);
$$;
revoke all on function public.usage_spend(text, timestamptz, uuid) from public, anon, authenticated;

-- Credits currently held by active subscribers. The server uses it to size its safety caps: nobody can legitimately
-- spend more than the credits that exist, so the caps are always set above that and only trip when something is wrong.
create or replace function public.credit_exposure()
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce(sum(credits), 0) from profiles where subscription_status in ('active', 'trialing');
$$;
revoke all on function public.credit_exposure() from public, anon, authenticated;

-- 4) Daily report: run `select * from usage_daily order by day desc;`
create or replace view public.usage_daily as
  select date_trunc('day', created_at) as day, kind,
         count(*) as requests, sum(calls) as calls,
         sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens,
         coalesce(sum(units),0) as video_seconds,
         round(sum(est_cost_usd)::numeric, 2) as est_cost_usd,
         count(*) filter (where ok is false) as failed
  from api_usage group by 1, 2;
revoke all on public.usage_daily from public, anon, authenticated;
