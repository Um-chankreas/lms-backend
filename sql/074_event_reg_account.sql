-- Sign-ups from the app use the student's account (name, phone) instead of a typed form, and some
-- accounts have no phone. So phone may be empty; one sign-up per account per event. Run after 073.
alter table public.event_registrations alter column phone drop not null;
create unique index if not exists event_registrations_event_user_uniq
  on public.event_registrations (event_id, user_id) where user_id is not null;
