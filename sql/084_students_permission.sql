-- Adds the 'students' feature (the Students / follow-up page) to the Permissions matrix.
-- Seeded so nothing changes on deploy: staff keep the page, students never had it.
-- Run in the Supabase SQL editor BEFORE deploying the backend: without these rows
-- the page is off for everyone (a missing row counts as "not allowed").

insert into public.role_permissions (role, feature_key, allowed) values
  ('student', 'students', false),
  ('teacher', 'students', true),
  ('admin', 'students', true),
  ('super_admin', 'students', true)
on conflict (role, feature_key) do nothing;
