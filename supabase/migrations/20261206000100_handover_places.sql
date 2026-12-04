-- ---------------------------------------------------------------------------
-- Handover places (stage 3). A car can offer, besides the host's own place,
-- pickup and return at KLIA (T1 or T2, one fee per direction) and delivery to
-- the renter's address (a base fee plus a fee per km, up to a distance). Each
-- value the host sets is held to a cap the owner sets here; a quote takes the
-- lower of the car's value and the cap, so a lowered cap applies at once.
--
-- Columns only: nothing here changes a booking function or an existing check.
-- ---------------------------------------------------------------------------

alter table public.app_settings
  add column klia_fee_cap_sen int not null default 8000 check (klia_fee_cap_sen between 0 and 100000),
  add column delivery_base_fee_cap_sen int not null default 3000 check (delivery_base_fee_cap_sen between 0 and 100000),
  add column delivery_per_km_cap_sen int not null default 200 check (delivery_per_km_cap_sen between 0 and 10000),
  add column delivery_max_km_cap int not null default 50 check (delivery_max_km_cap between 1 and 300),
  -- Where to meet at each terminal, in both languages. A host cannot turn KLIA on while any is empty.
  add column klia_t1_instructions_ms text not null default '',
  add column klia_t1_instructions_en text not null default '',
  add column klia_t2_instructions_ms text not null default '',
  add column klia_t2_instructions_en text not null default '';

alter table public.vehicles
  add column klia_enabled boolean not null default false,
  add column klia_fee_sen int not null default 0 check (klia_fee_sen >= 0),
  add column delivery_enabled boolean not null default false,
  add column delivery_base_fee_sen int not null default 0 check (delivery_base_fee_sen >= 0),
  add column delivery_per_km_sen int not null default 0 check (delivery_per_km_sen >= 0),
  add column delivery_max_km int not null default 0 check (delivery_max_km between 0 and 300),
  -- Where a delivery starts and a collection ends: geocoded from the address and postcode when the car is saved with
  -- delivery on. Private like the address: never in public_vehicles.
  add column home_lat double precision,
  add column home_lng double precision;

-- ---------------------------------------------------------------------------
-- public_vehicles: the same columns in the same order and the same rows, then
-- the place options at the end. Never the home location.
-- ---------------------------------------------------------------------------
create or replace view public.public_vehicles with (security_barrier = true) as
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
  case when h.is_business then h.display_name else split_part(h.display_name, ' ', 1) end as host_first_name,
  (
    select p.storage_path from public.vehicle_photos p
    where p.vehicle_id = v.id
    order by p.sort_order, p.created_at, p.id
    limit 1
  ) as cover_photo_path,
  m.sort_order,
  not h.is_business as is_community,
  v.klia_enabled,
  v.klia_fee_sen,
  v.delivery_enabled,
  v.delivery_base_fee_sen,
  v.delivery_per_km_sen,
  v.delivery_max_km
from public.vehicles v
join public.vehicle_models m on m.id = v.model_id
join public.hosts h on h.id = v.host_id
where v.listing_status = 'listed'
  and h.status = 'approved'
  and m.status <> 'hidden'
  and v.daily_rate_sen > 0;

revoke all on public.public_vehicles from anon, authenticated;
grant select on public.public_vehicles to anon, authenticated;
grant all on public.public_vehicles to service_role;
