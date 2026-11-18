-- A meeting link (Zoom, Google Meet, Telegram...) per session. Run after 071.
alter table public.event_sessions
  add column if not exists meeting_url text;
