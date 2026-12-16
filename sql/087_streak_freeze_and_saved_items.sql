-- 1. Days a streak freeze saved (utils/streak.js). Kept apart from
--    activity_days so reports still only count days really studied.
-- 2. Things a student made in the app that used to live on one phone only:
--    lesson notes, best mock exam scores and the list of missed questions
--    (routes/saved.routes.js).
--
-- Run in the Supabase SQL editor (dev + prod) BEFORE deploying the server code.

create table if not exists public.streak_freeze_days (
  student_id uuid not null references public.users(id) on delete cascade,
  day        date not null,
  created_at timestamptz not null default now(),
  primary key (student_id, day)
);

create table if not exists public.student_saved_items (
  student_id uuid not null references public.users(id) on delete cascade,
  kind       text not null check (kind in ('note', 'exam', 'mistake')),
  item_key   text not null,
  data       jsonb not null,
  changed_at timestamptz not null,               -- when the phone made the change
  primary key (student_id, kind, item_key)
);

-- Only the server touches these (it uses the service role).
alter table public.streak_freeze_days  enable row level security;
alter table public.student_saved_items enable row level security;
grant all on public.streak_freeze_days  to service_role;
grant all on public.student_saved_items to service_role;
