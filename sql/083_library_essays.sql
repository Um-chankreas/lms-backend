-- Library > Essays tab: sample Khmer essays (Grade 12 តែងសេចក្ដី) collected from
-- teacher sites, browsed by category in the mobile Library. Content is loaded by
-- `node scripts/import-essays.js <folder>`; the API is read-only (/api/essays).
--
-- Run in the Supabase SQL editor (dev and prod) BEFORE running the importer.

create table if not exists public.library_essays (
  id uuid primary key,
  category text not null,              -- explanatory | discussion | comparative | narrative | other | knowledge
  title text not null,                 -- the essay prompt / topic
  body_md text not null,
  source_url text,
  source_site text,
  published_on date,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists library_essays_category_idx
  on public.library_essays (category, sort_order);
