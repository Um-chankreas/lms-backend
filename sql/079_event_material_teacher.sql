-- Who teaches a training video and how long it is. Run after 078.
alter table public.event_materials
  add column if not exists teacher text,
  add column if not exists duration_min integer;
