-- Read-only verification. Run in SQL editor or with supabase-admin.mjs.
-- This script never reads secret values, scan tokens or stored price payloads.

select rolname as role_name,
  has_schema_privilege(rolname, 'gold_private', 'USAGE') as private_schema_usage,
  has_function_privilege(rolname, 'public.gold_prices()', 'EXECUTE') as read_prices,
  has_function_privilege(rolname, 'public.gold_refresh()', 'EXECUTE') as request_refresh,
  has_function_privilege(rolname, 'public.gold_scan_context(uuid)', 'EXECUTE') as read_scan_context,
  has_function_privilege(rolname, 'public.gold_publish(uuid,jsonb)', 'EXECUTE') as publish_prices
from pg_catalog.pg_roles
where rolname in ('anon', 'authenticated', 'service_role')
order by rolname;

select n.nspname as schema_name, c.relname as table_name,
  c.relrowsecurity as row_level_security_enabled
from pg_catalog.pg_class c
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'gold_private' and c.relname = 'scan_state';

select p.oid::regprocedure as function_name,
  p.prosecdef as security_definer, p.proconfig as function_settings
from pg_catalog.pg_proc p
join pg_catalog.pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('gold_prices', 'gold_refresh', 'gold_scan_context', 'gold_publish');

select jobname, schedule, active
from cron.job
where jobname in ('gold-scan-morning', 'gold-scan-day', 'gold-scan-evening')
order by jobname;

select name, count(*) as configured_entries
from vault.secrets
where name in ('gold_scan_url', 'gold_scan_secret', 'gold_scan_gateway_jwt')
group by name
order by name;
