-- Exact video length in seconds (shown as h:mm:ss). Run after 080.
alter table public.event_materials add column if not exists duration_sec integer;
update public.event_materials set duration_sec = duration_min * 60 where duration_sec is null and duration_min is not null;
