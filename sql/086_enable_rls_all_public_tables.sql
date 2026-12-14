-- 086_enable_rls_all_public_tables.sql
--
-- Closes the gap where most public tables had no row level security.
-- Before this, 49 of 69 tables (users included, with its email, role,
-- password hash and phone columns) were readable by the `anon` role,
-- because Supabase grants public-schema tables to anon by default and
-- nothing restricted them.
--
-- Why this is safe to run on its own, with no coordinated app release:
--   * lms-backend connects with SUPABASE_SERVICE_KEY (src/config/supabase.js).
--     service_role bypasses RLS, so every existing query keeps working.
--   * The mobile app has had no Supabase client since v1.0.3 (Sep 2026);
--     it talks only to this API. romduol-web has no Supabase dependency.
--   * No anon key is used anywhere in server code.
-- Enabling RLS with no policies therefore denies anon/authenticated and
-- leaves service_role untouched.
--
-- NOTE: this does NOT invalidate the anon key that shipped inside app
-- builds v1.0.0-v1.0.3. Rotate that key in the Supabase dashboard as well.

do $$
declare
  r record;
  n int := 0;
begin
  for r in
    select c.relname
      from pg_class c
      join pg_namespace ns on ns.oid = c.relnamespace
     where ns.nspname = 'public'
       and c.relkind = 'r'
       and not c.relrowsecurity
     order by c.relname
  loop
    execute format('alter table public.%I enable row level security', r.relname);
    execute format('grant all on public.%I to service_role', r.relname);
    n := n + 1;
    raise notice 'RLS enabled: public.%', r.relname;
  end loop;
  raise notice 'Done. Tables newly protected: %', n;
end $$;

-- Verification: expect zero rows.
-- select c.relname from pg_class c join pg_namespace ns on ns.oid=c.relnamespace
--  where ns.nspname='public' and c.relkind='r' and not c.relrowsecurity;
