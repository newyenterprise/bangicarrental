-- Bangi Car Rental: corrections found in the final review of the marketplace release.

-- ---------------------------------------------------------------------------
-- move_booking: the turnaround time after a booking is the car's own
-- (vehicles.prep_buffer_minutes), as for holds and payments, not the car
-- type's. Same signature, same behaviour otherwise.
-- ---------------------------------------------------------------------------
create or replace function public.move_booking(
  p_booking_id uuid,
  p_vehicle_id uuid,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_actor uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_vehicle public.vehicles;
begin
  if p_ends_at <= p_starts_at then
    raise exception 'INVALID_PERIOD';
  end if;
  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found or v_booking.status <> 'confirmed' or v_booking.rental_status <> 'not_started' then
    raise exception 'NOT_MOVABLE';
  end if;
  select * into v_vehicle from public.vehicles where id = p_vehicle_id;
  if not found then
    raise exception 'VEHICLE_NOT_FOUND';
  end if;

  begin
    update public.occupancy
      set vehicle_id = p_vehicle_id,
          period = tstzrange(p_starts_at, p_ends_at + make_interval(mins => v_vehicle.prep_buffer_minutes), '[)')
      where booking_id = p_booking_id;
    if not found then
      insert into public.occupancy (vehicle_id, period, kind, booking_id, created_by)
      values (p_vehicle_id,
              tstzrange(p_starts_at, p_ends_at + make_interval(mins => v_vehicle.prep_buffer_minutes), '[)'),
              'booking', p_booking_id, p_actor);
    end if;
  exception when exclusion_violation then
    raise exception 'UNAVAILABLE';
  end;

  update public.bookings
    set vehicle_id = p_vehicle_id, model_id = v_vehicle.model_id,
        starts_at = p_starts_at, ends_at = p_ends_at,
        days = public.rental_days(p_starts_at, p_ends_at),
        details_version = details_version + 1, updated_at = now()
    where id = p_booking_id;

  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (p_actor, 'admin', 'booking.moved', p_booking_id, 'booking', p_booking_id::text,
          jsonb_build_object(
            'from', jsonb_build_object('vehicle_id', v_booking.vehicle_id, 'starts_at', v_booking.starts_at, 'ends_at', v_booking.ends_at),
            'to', jsonb_build_object('vehicle_id', p_vehicle_id, 'starts_at', p_starts_at, 'ends_at', p_ends_at)));
  return true;
end;
$$;

revoke all on function public.move_booking(uuid, uuid, timestamptz, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.move_booking(uuid, uuid, timestamptz, timestamptz, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- public_vehicles: the business's cars show the business's whole name ("Bangi
-- Car Rental", not "Bangi"); a community host still shows only their first
-- name. Same columns in the same order, same rows, same security barrier.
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
