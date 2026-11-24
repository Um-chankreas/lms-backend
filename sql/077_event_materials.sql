-- Training videos and PDFs for an event (e.g. the RST training camp), one set per group.
-- Run in the Supabase SQL editor (dev and prod), after 076.
create table if not exists public.event_materials (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  group_name text,                                   -- one of the event's groups; null = shown to every group
  kind text not null check (kind in ('video', 'pdf')),
  title text not null,
  url text not null,                                 -- video link, or the public URL of the uploaded PDF
  file_path text,                                    -- storage path when a PDF was uploaded (so it can be removed)
  file_size integer,
  position integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists event_materials_event_idx on public.event_materials (event_id, group_name, position);
grant all on public.event_materials to service_role;
