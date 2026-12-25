-- READ-ONLY. Run in the Supabase SQL editor and send me the result (no secrets in it).
-- It shows how your live credit functions are written and whether they look atomic under concurrent requests.
-- "Atomic" means: one UPDATE that checks the balance and subtracts in the same statement, for example
--     update profiles set credits = credits - p_cost where id = p_user and credits >= p_cost returning credits
-- A read-then-write version (select credits, then update) can overdraw when two requests arrive together.
select p.proname,
       (pg_get_functiondef(p.oid) ~* 'update\s+(public\.)?profiles[\s\S]{0,200}credits\s*=\s*credits\s*-\s*p_\w+[\s\S]{0,200}credits\s*>=') as looks_atomic_spend,
       pg_get_functiondef(p.oid) as definition
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('spend_credits', 'add_credits', 'refill_credits')
order by p.proname;
