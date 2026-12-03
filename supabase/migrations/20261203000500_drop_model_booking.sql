-- Bangi Car Rental: the site books a specific car now.
-- The three per-model functions are no longer called anywhere, so they go.
-- create_booking_hold calls quote_rental, so it is dropped first.
drop function if exists public.create_booking_hold(uuid, timestamptz, timestamptz, text, text, text, text, text);
drop function if exists public.model_is_available(uuid, timestamptz, timestamptz);
drop function if exists public.quote_rental(uuid, timestamptz, timestamptz);

-- The public listing view gains one column, last: whether the car belongs to a
-- community host rather than the business. The site shows community cars as
-- "opening soon" until community bookings are switched on. Same rows, same
-- security barrier; still no registration number, address, postcode or host id.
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
  split_part(h.display_name, ' ', 1) as host_first_name,
  (
    select p.storage_path from public.vehicle_photos p
    where p.vehicle_id = v.id
    order by p.sort_order, p.created_at, p.id
    limit 1
  ) as cover_photo_path,
  m.sort_order,
  not h.is_business as is_community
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
