-- Thumbnail for an uploaded training video. Run after 077.
alter table public.event_materials
  add column if not exists thumb_url text,
  add column if not exists thumb_path text;
