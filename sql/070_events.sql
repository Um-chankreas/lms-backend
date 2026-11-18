-- Events (bootcamps, trainings, workshops): a set of sessions, with optional
-- QR sign-up. Run in the Supabase SQL editor (dev and prod), after 069.

create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.users(id) on delete cascade,
  title text not null,
  description text,
  audience text not null default 'students' check (audience in ('students', 'teachers')),
  invited_text text,
  start_date date not null,
  end_date date not null,
  reg_enabled boolean not null default false,
  reg_open boolean not null default true,
  reg_code text unique,
  capacity integer,                       -- null / 0 = no limit
  reg_deadline date,                      -- last day people can sign up (Cambodia date)
  reg_approval boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint events_dates_order check (end_date >= start_date)
);
create index if not exists events_owner_idx on public.events (owner_id);

create table if not exists public.event_sessions (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  title text not null,
  session_date date not null,
  start_time time not null,
  end_time time not null,
  trainer text,
  created_at timestamptz not null default now(),
  constraint event_sessions_time_order check (start_time < end_time)
);
create index if not exists event_sessions_event_idx on public.event_sessions (event_id, session_date);

create table if not exists public.event_registrations (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null,
  phone text not null,                    -- E.164, see src/utils/phone.js
  telegram text,
  grade text,
  province text,
  status text not null default 'pending' check (status in ('pending', 'approved', 'declined')),
  user_id uuid references public.users(id) on delete set null,   -- the Romduol account with this phone, if any
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  unique (event_id, phone)
);
create index if not exists event_registrations_event_idx on public.event_registrations (event_id, status);

-- Only the backend (service_role) touches these tables.
grant all on public.events, public.event_sessions, public.event_registrations to service_role;
