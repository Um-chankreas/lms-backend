-- Event groups (e.g. "Grades 4–7"), sessions per group, no-class days and
-- all-groups milestones. Run in the Supabase SQL editor after 070.

alter table public.events
  add column if not exists groups text[] not null default '{}';

alter table public.event_sessions
  add column if not exists group_name text,                                   -- null = every group
  add column if not exists kind text not null default 'class'
    check (kind in ('class', 'break', 'milestone'));

alter table public.event_registrations
  add column if not exists group_name text;
