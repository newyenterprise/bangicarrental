-- Bangi Car Rental: listings.
-- A vehicle becomes a listing owned by a host. Existing cars and bookings move
-- to the business host, keeping today's prices and pickup details. Price limits
-- sit on the car type (vehicle_models). Visitors read listings through the view
-- public_vehicles, hosts read their bookings through host_bookings; neither
-- gets access to the underlying tables.

-- ---------------------------------------------------------------------------
-- Price limits per car type (null means no limit)
-- ---------------------------------------------------------------------------
alter table public.vehicle_models
  add column min_daily_rate_sen int check (min_daily_rate_sen >= 0),
  add column max_daily_rate_sen int check (max_daily_rate_sen >= 0),
  add column max_deposit_sen int check (max_deposit_sen >= 0);

-- ---------------------------------------------------------------------------
-- Vehicles: owner, price and listing details
-- ---------------------------------------------------------------------------
alter table public.vehicles
  add column host_id uuid references public.hosts (id),
  add column daily_rate_sen int not null default 0 check (daily_rate_sen >= 0),
  add column deposit_sen int not null default 0 check (deposit_sen >= 0),
  add column prep_buffer_minutes int not null default 120 check (prep_buffer_minutes between 0 and 2880),
  add column description_ms text not null default '',
  add column description_en text not null default '',
  add column area text not null default '',
  add column address text not null default '',
  add column postcode text not null default '',
  add column pickup_instructions_ms text not null default '',
  add column pickup_instructions_en text not null default '',
  add column listing_status text not null default 'draft'
    check (listing_status in ('draft', 'pending_review', 'listed', 'paused', 'rejected', 'suspended')),
  add column review_note text,
  add column road_tax_expiry date,
  add column insurance_expiry date,
  add column updated_at timestamptz not null default now();

-- Every existing car belongs to the business and carries its model's price,
-- the settings' pickup details, and is listed while it was active and its car
-- type was bookable. Before this release only cars of bookable types could be
-- booked; a 'preview' type now only changes how a type with no cars is shown,
-- so an active car under a preview type starts paused rather than going public.
update public.vehicles v
set host_id = (select id from public.hosts where is_business),
    daily_rate_sen = m.daily_rate_sen,
    deposit_sen = m.deposit_sen,
    prep_buffer_minutes = m.prep_buffer_minutes,
    area = s.pickup_area,
    pickup_instructions_ms = s.pickup_instructions_ms,
    pickup_instructions_en = s.pickup_instructions_en,
    listing_status = case when v.active and m.status = 'bookable' then 'listed' else 'paused' end
from public.vehicle_models m, public.app_settings s
where m.id = v.model_id and s.id = 1;

alter table public.vehicles alter column host_id set not null;
create index vehicles_host_idx on public.vehicles (host_id);

-- ---------------------------------------------------------------------------
-- Bookings: the host who is paid for the rental
-- ---------------------------------------------------------------------------
alter table public.bookings add column host_id uuid references public.hosts (id);

update public.bookings b
set host_id = v.host_id
from public.vehicles v
where v.id = b.vehicle_id;

alter table public.bookings alter column host_id set not null;
create index bookings_host_idx on public.bookings (host_id);

-- The booking's host is always the host of its vehicle: set when the booking is
-- created (code such as create_booking_hold does not name a host) and again when
-- an admin moves it to another car (move_booking). A BEFORE trigger runs before
-- NOT NULL is checked.
create or replace function public.set_booking_host()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  select host_id into new.host_id from public.vehicles where id = new.vehicle_id;
  return new;
end;
$$;

revoke all on function public.set_booking_host() from public, anon, authenticated;
grant execute on function public.set_booking_host() to service_role;

create trigger bookings_set_host
  before insert or update of vehicle_id on public.bookings
  for each row execute function public.set_booking_host();

-- Host documents can now point at a vehicle (grant, road tax, insurance).
alter table public.host_documents
  add constraint host_documents_vehicle_id_fkey foreign key (vehicle_id) references public.vehicles (id);
create index host_documents_vehicle_idx on public.host_documents (vehicle_id);

-- ---------------------------------------------------------------------------
-- Vehicle photos
-- ---------------------------------------------------------------------------
create table public.vehicle_photos (
  id uuid primary key default gen_random_uuid(),
  vehicle_id uuid not null references public.vehicles (id) on delete cascade,
  storage_path text not null unique,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);
create index vehicle_photos_vehicle_idx on public.vehicle_photos (vehicle_id, sort_order);

-- ---------------------------------------------------------------------------
-- Access rules. Hosts read what belongs to their own cars; they get no policy
-- on bookings. The helpers are security definer so a policy on one table can
-- look at another without that table's own policies getting in the way.
-- ---------------------------------------------------------------------------
create or replace function public.host_owns_vehicle(p_vehicle_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.vehicles v where v.id = p_vehicle_id and v.host_id = public.my_host_id()
  );
$$;

create or replace function public.host_owns_booking(p_booking_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.bookings b where b.id = p_booking_id and b.host_id = public.my_host_id()
  );
$$;

-- These two are executable by authenticated because the row level security
-- policies below call them as the querying role. They only tell the caller
-- whether they own the given id, nothing else.
revoke all on function public.host_owns_vehicle(uuid) from public, anon;
grant execute on function public.host_owns_vehicle(uuid) to authenticated, service_role;
revoke all on function public.host_owns_booking(uuid) from public, anon;
grant execute on function public.host_owns_booking(uuid) to authenticated, service_role;

alter table public.vehicle_photos enable row level security;
revoke all on public.vehicle_photos from anon, authenticated;
grant select on public.vehicle_photos to authenticated;
grant all on public.vehicle_photos to service_role;

create policy "host reads own vehicles" on public.vehicles
  for select to authenticated using (host_id = public.my_host_id());
create policy "host reads own occupancy" on public.occupancy
  for select to authenticated using (public.host_owns_vehicle(vehicle_id));
create policy "host reads own handovers" on public.handovers
  for select to authenticated using (public.host_owns_booking(booking_id));
create policy "host reads own handover photos" on public.handover_photos
  for select to authenticated using (public.host_owns_booking(booking_id));
create policy "own vehicle photos" on public.vehicle_photos
  for select to authenticated using (public.host_owns_vehicle(vehicle_id) or public.is_admin());

-- ---------------------------------------------------------------------------
-- Views. These run with the rights of the role that owns them (the default),
-- so they work for roles that cannot read the tables underneath. Each view
-- filters inside itself and lists only the columns it means to expose.
-- ---------------------------------------------------------------------------

-- What a visitor may see of a car: no registration number, no address.
create view public.public_vehicles with (security_barrier = true) as
select
  v.id,
  v.model_id,
  m.name as model_name,
  m.slug as model_slug,
  m.seats,
  m.transmission,
  v.model_year,
  v.colour,
  v.description_ms,
  v.description_en,
  v.area,
  v.daily_rate_sen,
  v.deposit_sen,
  split_part(h.display_name, ' ', 1) as host_first_name,
  (
    select p.storage_path from public.vehicle_photos p
    where p.vehicle_id = v.id
    order by p.sort_order, p.created_at, p.id
    limit 1
  ) as cover_photo_path,
  m.sort_order
from public.vehicles v
join public.vehicle_models m on m.id = v.model_id
join public.hosts h on h.id = v.host_id
where v.listing_status = 'listed'
  and h.status = 'approved'
  and m.status <> 'hidden'
  and v.daily_rate_sen > 0;

-- A host's own bookings. The renter's phone is shared once the booking is paid.
create view public.host_bookings with (security_barrier = true) as
select
  b.id,
  b.reference,
  b.vehicle_id,
  b.starts_at,
  b.ends_at,
  b.status,
  b.payment_status,
  b.rental_status,
  b.days,
  b.rental_total_sen,
  b.deposit_sen,
  b.customer_name,
  case when b.status = 'confirmed' then b.customer_phone end as customer_phone
from public.bookings b
where b.host_id = public.current_host_id();

revoke all on public.public_vehicles, public.host_bookings from anon, authenticated;
grant select on public.public_vehicles to anon, authenticated;
grant select on public.host_bookings to authenticated;
grant all on public.public_vehicles, public.host_bookings to service_role;
