-- Bangi Car Rental: hosts.
-- A host is an approved resident who lists their own car, or the business
-- itself (one row with no user). Writes go through the service role only;
-- hosts and admins get SELECT policies, as everywhere else.

-- ---------------------------------------------------------------------------
-- Settings for the community marketplace
-- ---------------------------------------------------------------------------
alter table public.app_settings
  add column community_bookings_enabled boolean not null default false,
  add column host_postcodes text[] not null default '{43000,43650}',
  add column host_terms_version int not null default 1 check (host_terms_version >= 1),
  add column host_terms_ms text not null default '',
  add column host_terms_en text not null default '',
  add column max_vehicle_age_years int not null default 10 check (max_vehicle_age_years between 1 and 50);

-- ---------------------------------------------------------------------------
-- Hosts
-- ---------------------------------------------------------------------------
create table public.hosts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references auth.users (id),
  is_business boolean not null default false,
  legal_name text not null default '',
  id_number text not null default '',
  display_name text not null default '',
  phone text not null default '',
  address text not null default '',
  postcode text not null default '',
  bank_name text not null default '',
  bank_account_name text not null default '',
  bank_account_no text not null default '',
  commission_pct numeric(5,2) check (commission_pct between 0 and 100),
  status text not null default 'applied' check (status in ('applied', 'approved', 'rejected', 'suspended')),
  decision_note text not null default '',
  terms_version int,
  terms_accepted_at timestamptz,
  decided_at timestamptz,
  decided_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint hosts_business_has_no_user check (is_business = (user_id is null))
);

-- At most one business host.
create unique index hosts_one_business on public.hosts (is_business) where is_business;

-- ---------------------------------------------------------------------------
-- Host documents (MyKad, proof of address and per-car papers).
-- vehicle_id gets its foreign key to vehicles in a later migration.
-- ---------------------------------------------------------------------------
create table public.host_documents (
  id uuid primary key default gen_random_uuid(),
  host_id uuid not null references public.hosts (id),
  vehicle_id uuid,
  kind text not null check (kind in ('mykad', 'address_proof', 'grant', 'road_tax', 'insurance')),
  storage_path text not null unique,
  mime_type text not null,
  size_bytes int not null check (size_bytes >= 0),
  status text not null default 'active' check (status in ('active', 'superseded', 'deleted')),
  uploaded_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index host_documents_host_idx on public.host_documents (host_id);

-- ---------------------------------------------------------------------------
-- The business host: the company's own cars, no commission.
-- ---------------------------------------------------------------------------
insert into public.hosts (is_business, legal_name, display_name, commission_pct, status, decided_at)
select true, coalesce(nullif(company_name, ''), display_name), display_name, 0, 'approved', now()
from public.app_settings
where id = 1;

-- ---------------------------------------------------------------------------
-- Who is the caller as a host? Callable by signed-in users: they only ever
-- learn their own host id.
-- ---------------------------------------------------------------------------
create or replace function public.my_host_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select id from public.hosts where user_id = auth.uid();
$$;

create or replace function public.current_host_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select id from public.hosts where user_id = auth.uid() and status = 'approved';
$$;

revoke all on function public.my_host_id() from public, anon;
grant execute on function public.my_host_id() to authenticated, service_role;
revoke all on function public.current_host_id() from public, anon;
grant execute on function public.current_host_id() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------
alter table public.hosts enable row level security;
alter table public.host_documents enable row level security;

revoke all on public.hosts, public.host_documents from anon, authenticated;
grant select on public.hosts, public.host_documents to authenticated;
grant all on public.hosts, public.host_documents to service_role;

create policy "own host" on public.hosts
  for select to authenticated
  using (user_id = auth.uid() or public.is_admin());

create policy "own host documents" on public.host_documents
  for select to authenticated
  using (host_id = public.my_host_id() or public.is_admin());

-- ---------------------------------------------------------------------------
-- Storage buckets. No storage.objects policies on purpose, as for the other
-- private buckets: the server checks ownership and signs URLs.
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('host-documents', 'host-documents', false, 10485760,
   array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf']),
  ('listing-photos', 'listing-photos', true, 5242880,
   array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;
