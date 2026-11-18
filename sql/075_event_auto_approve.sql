-- New events accept sign-ups straight away (no approval step) unless the teacher turns approval on.
-- Run after 074. To switch EXISTING events to automatic too (optional):
--   update public.events set reg_approval = false;
--   update public.event_registrations set status = 'approved', decided_at = now() where status = 'pending';
alter table public.events alter column reg_approval set default false;
