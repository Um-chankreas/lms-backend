-- The class (date + time) a training video belongs to. Run after 079.
alter table public.event_materials
  add column if not exists class_date date,
  add column if not exists class_start time,
  add column if not exists class_end time;
