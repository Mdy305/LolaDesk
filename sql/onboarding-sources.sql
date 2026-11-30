-- Onboarding raw sources (Nov 30, 2026). Idempotent: safe to run twice.
-- Stores the text Lola read during onboarding (website pages, Google listing and reviews,
-- Instagram, menu notes, location) so it can be re-read, searched and cited later.
-- Apply in Supabase → SQL Editor → paste → Run. Until it is applied, onboarding still works:
-- storing fails quietly and nothing else changes.

create table if not exists public.tenant_sources (
  tenant_id     uuid        not null references public.tenants(id) on delete cascade,
  source_key    text        not null,
  kind          text        not null check (kind in ('website_page','booking_page','google_profile','google_review','instagram_profile','menu_notes','location')),
  url           text,
  content_hash  text        not null,
  raw_text      text        not null,
  bytes         integer     not null default 0,
  fetched_at    timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  primary key (tenant_id, source_key)
);

create index if not exists idx_tenant_sources_tenant_kind on public.tenant_sources (tenant_id, kind);

-- Server-only table: the app reads and writes it with the service role (which bypasses RLS).
-- RLS on with no policies means anon and signed-in browser clients get nothing.
alter table public.tenant_sources enable row level security;
