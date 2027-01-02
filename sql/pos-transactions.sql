-- Checkout + client memberships. Created automatically (api/lib/migrate.js ensureCheckoutSchema); safe to re-run.

create table if not exists public.pos_transactions (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references public.tenants(id) on delete cascade,
  stripe_id         text,
  payment_method    text not null,
  status            text not null default 'pending',
  subtotal_cents    int not null default 0,
  discount_cents    int not null default 0,
  deposit_cents     int not null default 0,
  tax_cents         int not null default 0,
  tip_cents         int not null default 0,
  total_cents       int not null,
  cash_given_cents  int,
  cash_change_cents int,
  items             jsonb not null default '[]'::jsonb,
  benefits          jsonb not null default '[]'::jsonb,
  membership_id     uuid,
  booking_id        uuid,
  client_id         uuid,
  client_name       text,
  client_phone      text,
  client_email      text,
  card_last4        text,
  cashier_user_id   uuid,
  payment_link_url  text,
  created_at        timestamptz not null default now(),
  paid_at           timestamptz,
  refunded_at       timestamptz,
  refunded_amount_cents int
);
create index if not exists pos_transactions_tenant_created_idx on public.pos_transactions (tenant_id, created_at desc);
create index if not exists pos_transactions_stripe_id_idx on public.pos_transactions (stripe_id);
create index if not exists pos_transactions_client_id_idx on public.pos_transactions (client_id) where client_id is not null;
create index if not exists pos_transactions_booking_idx on public.pos_transactions (booking_id) where booking_id is not null;
alter table public.pos_transactions enable row level security;
notify pgrst, 'reload schema';

create table if not exists public.membership_plans (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references public.tenants(id) on delete cascade,
  name                 text not null,
  description          text,
  price_cents          int not null check (price_cents >= 100),
  interval             text not null default 'month' check (interval in ('month','year')),
  included             jsonb not null default '[]'::jsonb,
  service_discount_pct int not null default 0 check (service_discount_pct between 0 and 100),
  product_discount_pct int not null default 0 check (product_discount_pct between 0 and 100),
  active               boolean not null default true,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists membership_plans_tenant_idx on public.membership_plans (tenant_id, active);
alter table public.membership_plans enable row level security;
notify pgrst, 'reload schema';

create table if not exists public.client_memberships (
  id                     uuid primary key default gen_random_uuid(),
  tenant_id              uuid not null references public.tenants(id) on delete cascade,
  plan_id                uuid references public.membership_plans(id) on delete set null,
  client_id              uuid references public.clients(id) on delete set null,
  contact                jsonb not null default '{}'::jsonb,
  terms                  jsonb not null default '{}'::jsonb,
  price_cents            int not null,
  interval               text not null default 'month',
  status                 text not null default 'pending',
  stripe_subscription_id text unique,
  stripe_customer_id     text,
  started_at             timestamptz,
  current_period_end     timestamptz,
  canceled_at            timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create index if not exists client_memberships_tenant_idx on public.client_memberships (tenant_id, status);
create index if not exists client_memberships_client_idx on public.client_memberships (tenant_id, client_id);
alter table public.client_memberships enable row level security;
notify pgrst, 'reload schema';

create table if not exists public.membership_uses (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references public.tenants(id) on delete cascade,
  membership_id uuid not null references public.client_memberships(id) on delete cascade,
  sale_id       uuid not null,
  service_id    uuid not null,
  n             int not null default 1,
  used_at       timestamptz not null default now(),
  unique (sale_id, service_id, n)
);
create index if not exists membership_uses_idx on public.membership_uses (membership_id, used_at desc);
alter table public.membership_uses enable row level security;
notify pgrst, 'reload schema';
