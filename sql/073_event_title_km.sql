-- Optional Khmer name for an event, shown on the share cards. Run after 072.
alter table public.events
  add column if not exists title_km text;
