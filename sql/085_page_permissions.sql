-- Adds Events, Devices, Agora Usage, Khmer Stories and Library to the Permissions matrix.
-- Seeded with today's access so nothing changes on deploy:
--   Events: teachers + admins · Devices / Agora Usage / Khmer Stories: admins · Library: everyone.
-- Run in the Supabase SQL editor BEFORE deploying the backend (a missing row = not allowed).

insert into public.role_permissions (role, feature_key, allowed) values
  ('student', 'events', false),      ('teacher', 'events', true),       ('admin', 'events', true),       ('super_admin', 'events', true),
  ('student', 'devices', false),     ('teacher', 'devices', false),     ('admin', 'devices', true),      ('super_admin', 'devices', true),
  ('student', 'agora_usage', false), ('teacher', 'agora_usage', false), ('admin', 'agora_usage', true),  ('super_admin', 'agora_usage', true),
  ('student', 'stories', false),     ('teacher', 'stories', false),     ('admin', 'stories', true),      ('super_admin', 'stories', true),
  ('student', 'library', true),      ('teacher', 'library', true),      ('admin', 'library', true),      ('super_admin', 'library', true)
on conflict (role, feature_key) do nothing;
