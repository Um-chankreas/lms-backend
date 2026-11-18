-- Class map v4: practice sessions with combo XP, per-unit mastery, chapter
-- surprise boxes, inventory items, jump / placement attempts.
--
-- Run in the Supabase SQL editor (dev, then prod). Everything is additive:
-- old routes keep working until the app moves to /api/practice/*.
--
-- Naming: "chapter" = public.lessons, "unit" = public.lesson_units.
-- A unit's question bank = the quiz_questions of every quiz with that unit_id.

-- ── XP ledger: richer rows ──────────────────────────────────────────────
-- `amount` stays the XP of the row and `reason` stays the source tag (the
-- leaderboard and breakdown read those), the new columns say how it came to be.
alter table public.xp_events
  add column if not exists source     text,
  add column if not exists ref_id     text,
  add column if not exists base_xp    integer,
  add column if not exists multiplier numeric;

-- Idempotency: one reward per (student, source, ref). ref_id is the session id
-- for practice answers ("<session>:<n>"), the unit id for unit_complete, the
-- chapter id for chapter rewards, the day for daily_goal, and so on.
create unique index if not exists xp_events_once_idx
  on public.xp_events (student_id, source, ref_id)
  where ref_id is not null;

-- ── Practice sessions ───────────────────────────────────────────────────
-- id is a UUID made on the phone, so a retried / queued upload hits the same row.
create table if not exists public.practice_sessions (
  id            uuid primary key,
  student_id    uuid not null references public.users(id) on delete cascade,
  unit_id       uuid references public.lesson_units(id) on delete cascade,
  chapter_id    uuid references public.lessons(id) on delete cascade,
  course_id     uuid references public.courses(id) on delete set null,
  kind          text not null check (kind in ('practice','review','jump','placement')),
  question_ids  jsonb not null default '[]'::jsonb,   -- what the server served
  correct_count integer,
  status        text not null default 'started' check (status in ('started','processing','done')),
  result        jsonb,                                -- the stored response: replays return it unchanged
  started_at    timestamptz not null default now(),
  finished_at   timestamptz
);
create index if not exists practice_sessions_student_idx on public.practice_sessions (student_id, finished_at desc);
create index if not exists practice_sessions_unit_idx    on public.practice_sessions (student_id, unit_id, finished_at desc);

create table if not exists public.practice_answers (
  session_id  uuid not null references public.practice_sessions(id) on delete cascade,
  question_id uuid not null,
  position    integer not null,
  correct     boolean not null,
  combo_after integer not null default 0,
  xp          integer not null default 0,
  primary key (session_id, question_id)
);
-- "not seen in the last 7 days" lookups.
alter table public.practice_answers add column if not exists used_hint boolean not null default false;
create index if not exists practice_answers_question_idx on public.practice_answers (question_id);

-- ── Per-unit progress and mastery ───────────────────────────────────────
-- mastery_step: 0 not started · 1 tried · 2 familiar · 3 proficient · 4 mastered
-- mastery_points: 0 / 0 / 50 / 80 / 100
create table if not exists public.unit_progress (
  student_id      uuid not null references public.users(id) on delete cascade,
  unit_id         uuid not null references public.lesson_units(id) on delete cascade,
  chapter_id      uuid references public.lessons(id) on delete cascade,
  course_id       uuid references public.courses(id) on delete set null,
  lesson_done_at  timestamptz,
  mastery_step    smallint not null default 0 check (mastery_step between 0 and 4),
  mastery_points  smallint not null default 0,
  good_sessions   integer not null default 0,         -- practice sessions with 4-5 correct
  good_days       integer not null default 0,         -- distinct days among them
  good_day_keys   text[]  not null default '{}',      -- those days, Cambodia date, YYYY-MM-DD
  jumped          boolean not null default false,
  proficient_at   timestamptz,
  review_stage    smallint not null default 0,        -- reviews passed since Proficient (due at +3, +7, +21, +45 days)
  review_due_at   timestamptz,
  completed_at    timestamptz,                        -- lesson done (or jumped) AND at least Familiar
  updated_at      timestamptz not null default now(),
  primary key (student_id, unit_id)
);
create index if not exists unit_progress_chapter_idx on public.unit_progress (student_id, chapter_id);
create index if not exists unit_progress_due_idx on public.unit_progress (student_id, review_due_at);

-- ── Chapter surprise boxes ──────────────────────────────────────────────
-- The contents are drawn when the box unlocks and stored here, so opening is
-- instant and works offline.
create table if not exists public.chapter_rewards (
  student_id   uuid not null references public.users(id) on delete cascade,
  chapter_id   uuid not null references public.lessons(id) on delete cascade,
  unlocked_at  timestamptz not null default now(),
  contents     jsonb not null,            -- { xp: 60, item: 'streak_freeze' | 'double_xp' | 'sticker' | 'frame' }
  opened_at    timestamptz,
  primary key (student_id, chapter_id)
);

-- ── Items (from boxes) ──────────────────────────────────────────────────
create table if not exists public.student_items (
  student_id uuid not null references public.users(id) on delete cascade,
  item       text not null,               -- 'streak_freeze' | 'double_xp' | 'sticker' | 'frame'
  quantity   integer not null default 0 check (quantity >= 0),
  primary key (student_id, item)
);

-- A double-XP item, once tapped, boosts XP until this moment.
alter table public.users
  add column if not exists double_xp_until timestamptz;

-- ── Jump Here / placement attempts ──────────────────────────────────────
create table if not exists public.jump_attempts (
  id           uuid primary key,
  student_id   uuid not null references public.users(id) on delete cascade,
  chapter_id   uuid references public.lessons(id) on delete cascade,   -- chapter being jumped TO (placement: the landing chapter)
  course_id    uuid references public.courses(id) on delete set null,
  kind         text not null check (kind in ('jump','placement')),
  score        integer,
  passed       boolean,
  attempted_at timestamptz not null default now()
);
create index if not exists jump_attempts_student_idx on public.jump_attempts (student_id, chapter_id, attempted_at desc);

-- Tables created in the SQL editor don't inherit the API role grants. The app
-- never talks to Postgres directly (only through the Express API running as
-- service_role), so the anon / authenticated roles get nothing.
grant all on public.practice_sessions, public.practice_answers, public.unit_progress,
             public.chapter_rewards, public.student_items, public.jump_attempts to service_role;
alter table public.practice_sessions enable row level security;
alter table public.practice_answers  enable row level security;
alter table public.unit_progress     enable row level security;
alter table public.chapter_rewards   enable row level security;
alter table public.student_items     enable row level security;
alter table public.jump_attempts     enable row level security;
