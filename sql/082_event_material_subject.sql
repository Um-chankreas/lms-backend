-- The subject of a training video (Math, Physics…), for filtering in the app. Run after 081.
alter table public.event_materials add column if not exists subject text;
