-- Bangi Car Rental: pricing and storing a trip (stage 3).
--
-- A booking names where the car is handed over each way: the host's place,
-- KLIA Terminal 1 or 2, or the renter's address, with a fee per direction that
-- goes to the host in full. trip_fees applies the rules of src/lib/trip-rules.ts
-- (tripIssue and legFeeSen) in the same order; quote_trip is quote_vehicle plus
-- the trip; book_vehicle is place_vehicle_booking (20261205000310) on a
-- quote_trip quote, refusing a total the renter was not shown.
--
-- Nothing here changes an existing function or check: the old booking
-- functions keep working, and a booking they make has both places at the host
-- and no fees (the column defaults). host_bookings gains columns at the end.

-- ---------------------------------------------------------------------------
-- The places on a booking
-- ---------------------------------------------------------------------------
alter table public.bookings
  add column pickup_place text not null default 'host' check (pickup_place in ('host', 'klia_t1', 'klia_t2', 'address')),
  add column return_place text not null default 'host' check (return_place in ('host', 'klia_t1', 'klia_t2', 'address')),
  -- For an address leg: the place picked from suggestions and the road distance from the car's home location.
  add column pickup_address text,
  add column pickup_place_id text,
  add column pickup_distance_m int check (pickup_distance_m >= 0),
  add column return_address text,
  add column return_place_id text,
  add column return_distance_m int check (return_distance_m >= 0),
  -- The fee of each direction, part of total_sen and host_earnings_sen.
  add column pickup_fee_sen int not null default 0 check (pickup_fee_sen >= 0),
  add column return_fee_sen int not null default 0 check (return_fee_sen >= 0),
  -- The arriving flight of a KLIA pickup; the departing flight of a KLIA return, when given.
  add column flight_number text,
  add column flight_arrives_at timestamptz,
  add column return_flight_number text;

-- ---------------------------------------------------------------------------
-- The fee of each direction of a trip on a car, or the reason it cannot be
-- booked, raised as the TripCode. The order is tripIssue's: the pickup leg,
-- then the return leg (an unknown place, or an address without its address,
-- place id or a whole distance, is INVALID_TRIP; KLIA or delivery the car does
-- not offer; an address past the maximum distance is TOO_FAR), then a KLIA
-- pickup's flight (FLIGHT_REQUIRED without a valid number or an arrival time;
-- FLIGHT_TIME when it lands after pickup or more than 12 hours before it),
-- then a KLIA return's optional flight number (INVALID_TRIP if malformed).
-- Each value is the lower of the car's and the settings' cap. The distance is
-- the server's own (only the service role can call this). A null trip is the
-- host trip.
-- ---------------------------------------------------------------------------
create or replace function public.trip_fees(p_vehicle_id uuid, p_trip jsonb, p_starts_at timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_vehicle public.vehicles;
  v_settings public.app_settings;
  v_trip jsonb := coalesce(p_trip, '{"pickup": {"place": "host"}, "return": {"place": "host"}}'::jsonb);
  v_klia_fee int;
  v_base_fee int;
  v_per_km int;
  v_max_km int;
  v_fees int[] := array[0, 0];
  v_keys text[] := array['pickup', 'return'];
  v_leg jsonb;
  v_distance numeric;
  v_flight text;
  v_arrives timestamptz;
begin
  select * into v_settings from public.app_settings where id = 1;
  select * into v_vehicle from public.vehicles where id = p_vehicle_id;
  if not found then
    raise exception 'VEHICLE_NOT_BOOKABLE';
  end if;
  if jsonb_typeof(v_trip) <> 'object' then
    raise exception 'INVALID_TRIP';
  end if;

  v_klia_fee := least(v_vehicle.klia_fee_sen, v_settings.klia_fee_cap_sen);
  v_base_fee := least(v_vehicle.delivery_base_fee_sen, v_settings.delivery_base_fee_cap_sen);
  v_per_km := least(v_vehicle.delivery_per_km_sen, v_settings.delivery_per_km_cap_sen);
  v_max_km := least(v_vehicle.delivery_max_km, v_settings.delivery_max_km_cap);

  for i in 1..2 loop
    v_leg := v_trip -> v_keys[i];
    if v_leg is null or jsonb_typeof(v_leg) <> 'object'
       or coalesce(v_leg ->> 'place', '') not in ('host', 'klia_t1', 'klia_t2', 'address') then
      raise exception 'INVALID_TRIP';
    end if;

    if v_leg ->> 'place' in ('klia_t1', 'klia_t2') then
      if not v_vehicle.klia_enabled then
        raise exception 'KLIA_UNAVAILABLE';
      end if;
      v_fees[i] := v_klia_fee;
    elsif v_leg ->> 'place' = 'address' then
      if not v_vehicle.delivery_enabled then
        raise exception 'DELIVERY_UNAVAILABLE';
      end if;
      if coalesce(btrim(v_leg ->> 'address', E' \t\r\n'), '') = ''
         or coalesce(btrim(v_leg ->> 'place_id', E' \t\r\n'), '') = ''
         or coalesce(jsonb_typeof(v_leg -> 'distance_m'), '') <> 'number' then
        raise exception 'INVALID_TRIP';
      end if;
      v_distance := (v_leg ->> 'distance_m')::numeric;
      if v_distance < 0 or v_distance <> trunc(v_distance) then
        raise exception 'INVALID_TRIP';
      end if;
      if v_distance > v_max_km * 1000 then
        raise exception 'TOO_FAR';
      end if;
      -- Base fee plus the fee per started km.
      v_fees[i] := v_base_fee + v_per_km * ceil(v_distance / 1000)::int;
    end if;
  end loop;

  if v_trip #>> '{pickup,place}' in ('klia_t1', 'klia_t2') then
    v_flight := upper(regexp_replace(coalesce(v_trip ->> 'flight_number', ''), '\s', '', 'g'));
    if v_flight !~ '^[A-Z0-9]{2,3}[0-9]{1,4}[A-Z]?$' or coalesce(v_trip ->> 'flight_arrives_at', '') = '' then
      raise exception 'FLIGHT_REQUIRED';
    end if;
    begin
      v_arrives := (v_trip ->> 'flight_arrives_at')::timestamptz;
    exception when data_exception then
      raise exception 'INVALID_TRIP';
    end;
    if v_arrives > p_starts_at or v_arrives < p_starts_at - interval '12 hours' then
      raise exception 'FLIGHT_TIME';
    end if;
  end if;

  if v_trip #>> '{return,place}' in ('klia_t1', 'klia_t2')
     and coalesce(btrim(v_trip ->> 'return_flight_number', E' \t\r\n'), '') <> ''
     and upper(regexp_replace(v_trip ->> 'return_flight_number', '\s', '', 'g')) !~ '^[A-Z0-9]{2,3}[0-9]{1,4}[A-Z]?$' then
    raise exception 'INVALID_TRIP';
  end if;

  return jsonb_build_object('pickup_fee_sen', v_fees[1], 'return_fee_sen', v_fees[2]);
end;
$$;

-- ---------------------------------------------------------------------------
-- quote_vehicle for a trip: the same quote, plus the trip as it is stored
-- (each leg with only what its place needs, the flight numbers in their normal
-- form), the fee of each direction and the two together. The delivery fees go
-- to the host in full, so they are added to host_earnings_sen and total_sen and
-- never to the service fee or the commission. A null trip is the host trip.
-- ---------------------------------------------------------------------------
create or replace function public.quote_trip(
  p_vehicle_id uuid,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_renter_id uuid,
  p_trip jsonb
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_quote jsonb;
  v_trip jsonb := coalesce(p_trip, '{"pickup": {"place": "host"}, "return": {"place": "host"}}'::jsonb);
  v_fees jsonb;
  v_pickup_fee int;
  v_return_fee int;
  v_stored jsonb := '{}'::jsonb;
  v_key text;
  v_leg jsonb;
begin
  v_quote := public.quote_vehicle(p_vehicle_id, p_starts_at, p_ends_at, p_renter_id);
  v_fees := public.trip_fees(p_vehicle_id, v_trip, p_starts_at);
  v_pickup_fee := (v_fees ->> 'pickup_fee_sen')::int;
  v_return_fee := (v_fees ->> 'return_fee_sen')::int;

  foreach v_key in array array['pickup', 'return'] loop
    v_leg := v_trip -> v_key;
    v_stored := v_stored || jsonb_build_object(
      v_key,
      case when v_leg ->> 'place' = 'address' then
        jsonb_build_object(
          'place', 'address',
          'address', btrim(v_leg ->> 'address', E' \t\r\n'),
          'place_id', btrim(v_leg ->> 'place_id', E' \t\r\n'),
          'distance_m', (v_leg ->> 'distance_m')::int
        )
      else jsonb_build_object('place', v_leg ->> 'place') end
    );
  end loop;
  if v_trip #>> '{pickup,place}' in ('klia_t1', 'klia_t2') then
    v_stored := v_stored || jsonb_build_object(
      'flight_number', upper(regexp_replace(v_trip ->> 'flight_number', '\s', '', 'g')),
      'flight_arrives_at', (v_trip ->> 'flight_arrives_at')::timestamptz
    );
  end if;
  if v_trip #>> '{return,place}' in ('klia_t1', 'klia_t2')
     and coalesce(btrim(v_trip ->> 'return_flight_number', E' \t\r\n'), '') <> '' then
    v_stored := v_stored || jsonb_build_object(
      'return_flight_number', upper(regexp_replace(v_trip ->> 'return_flight_number', '\s', '', 'g'))
    );
  end if;

  return v_quote || jsonb_build_object(
    'trip', v_stored,
    'pickup_fee_sen', v_pickup_fee,
    'return_fee_sen', v_return_fee,
    'delivery_fee_sen', v_pickup_fee + v_return_fee,
    'host_earnings_sen', (v_quote ->> 'host_earnings_sen')::int + v_pickup_fee + v_return_fee,
    'total_sen', (v_quote ->> 'total_sen')::int + v_pickup_fee + v_return_fee
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- An instant hold or a request for a trip. As place_vehicle_booking in
-- 20261205000310, on a quote_trip quote, with the places, fees and flights
-- stored on the booking. p_expected_total_sen is the total the renter was
-- shown: when it is missing, or the quote's total differs (a fee or the road
-- distance changed), PRICE_CHANGED and nothing is stored. A request also
-- tells the host and is audited, as create_vehicle_request does. Returns what
-- create_vehicle_request returns; host_respond_by is null for an instant hold.
-- ---------------------------------------------------------------------------
create or replace function public.book_vehicle(
  p_vehicle_id uuid,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_name text,
  p_email text,
  p_phone text,
  p_locale text,
  p_renter_id uuid,
  p_cancellation_terms text,
  p_mode text,
  p_trip jsonb,
  p_expected_total_sen int
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_quote jsonb;
  v_trip jsonb;
  v_settings public.app_settings;
  v_booking public.bookings;
  v_booking_id uuid := gen_random_uuid();
  v_reference text;
  v_expires timestamptz;
  v_respond_by timestamptz;
  v_period tstzrange;
  v_pending int;
begin
  if p_mode is null or p_mode not in ('instant', 'request') then
    raise exception 'INVALID_MODE';
  end if;
  if coalesce(trim(p_name), '') = '' or coalesce(trim(p_email), '') = '' or coalesce(trim(p_phone), '') = '' then
    raise exception 'INVALID_CONTACT';
  end if;
  v_quote := public.quote_trip(p_vehicle_id, p_starts_at, p_ends_at, p_renter_id, p_trip);
  v_trip := v_quote -> 'trip';
  select * into v_settings from public.app_settings where id = 1;

  if p_mode = 'instant' and v_quote ->> 'booking_mode' = 'request' then
    raise exception 'REQUEST_ONLY';
  end if;
  if p_mode = 'request' and v_quote ->> 'booking_mode' <> 'request' then
    raise exception 'INSTANT_ONLY';
  end if;

  -- The renter is never booked for an amount they were not shown, and without
  -- the total shown there is nothing to hold the price to.
  if p_expected_total_sen is null or p_expected_total_sen <> (v_quote ->> 'total_sen')::int then
    raise exception 'PRICE_CHANGED';
  end if;

  -- Requests waiting for an answer or a payment count, as holds do.
  select count(*) into v_pending
  from public.bookings
  where lower(customer_email) = lower(trim(p_email)) and status = 'pending_payment';
  if v_pending >= 2 then
    raise exception 'TOO_MANY_HOLDS';
  end if;

  if p_mode = 'request' then
    -- The host answers within host_response_hours, and at least two hours before the
    -- payment window must close (the lead time before pickup), so an accepted renter
    -- always has time to pay. Less than an hour to answer helps nobody.
    v_respond_by := least(
      now() + make_interval(hours => v_settings.host_response_hours),
      p_starts_at - make_interval(hours => v_settings.lead_time_hours + 2)
    );
    if v_respond_by < now() + interval '1 hour' then
      raise exception 'TOO_LATE_TO_REQUEST';
    end if;
    v_expires := v_respond_by;
  else
    -- The hold outlives the payment session by a short margin so the session is
    -- always closed (and reconciled) before the car is released.
    v_expires := now() + make_interval(mins => v_settings.hold_minutes + 3);
  end if;

  v_period := tstzrange(
    p_starts_at,
    p_ends_at + make_interval(mins => (v_quote ->> 'prep_buffer_minutes')::int),
    '[)'
  );
  v_reference := public.new_booking_reference();

  begin
    -- bookings.host_id is filled in from the vehicle by the bookings_set_host trigger.
    insert into public.bookings (
      id, reference, renter_id, customer_name, customer_email, customer_phone, locale, source,
      model_id, vehicle_id, starts_at, ends_at, status, payment_status,
      deposit_status, days, daily_rate_sen, rental_total_sen, deposit_sen,
      service_fee_pct, service_fee_sen, commission_pct, commission_sen, host_earnings_sen,
      total_sen, deposit_online, cancellation_policy, quote, hold_expires_at,
      approval_status, host_respond_by,
      pickup_place, pickup_address, pickup_place_id, pickup_distance_m,
      return_place, return_address, return_place_id, return_distance_m,
      pickup_fee_sen, return_fee_sen, flight_number, flight_arrives_at, return_flight_number
    ) values (
      v_booking_id, v_reference, p_renter_id, trim(p_name), lower(trim(p_email)), trim(p_phone),
      case when p_locale = 'en' then 'en' else 'ms' end, 'online',
      (v_quote ->> 'model_id')::uuid, p_vehicle_id, p_starts_at, p_ends_at, 'pending_payment', 'unpaid',
      case when (v_quote ->> 'deposit_sen')::int > 0 then 'due' else 'not_required' end,
      (v_quote ->> 'days')::int, (v_quote ->> 'daily_rate_sen')::int,
      (v_quote ->> 'rental_total_sen')::int, (v_quote ->> 'deposit_sen')::int,
      (v_quote ->> 'service_fee_pct')::numeric, (v_quote ->> 'service_fee_sen')::int,
      (v_quote ->> 'commission_pct')::numeric, (v_quote ->> 'commission_sen')::int,
      (v_quote ->> 'host_earnings_sen')::int, (v_quote ->> 'total_sen')::int,
      (v_quote ->> 'deposit_online')::boolean,
      v_quote -> 'cancellation_policy',
      v_quote || jsonb_build_object('quoted_at', now(), 'cancellation_terms', coalesce(p_cancellation_terms, '')),
      v_expires,
      case when p_mode = 'request' then 'pending' else 'not_required' end,
      v_respond_by,
      v_trip #>> '{pickup,place}', v_trip #>> '{pickup,address}', v_trip #>> '{pickup,place_id}',
      (v_trip #>> '{pickup,distance_m}')::int,
      v_trip #>> '{return,place}', v_trip #>> '{return,address}', v_trip #>> '{return,place_id}',
      (v_trip #>> '{return,distance_m}')::int,
      (v_quote ->> 'pickup_fee_sen')::int, (v_quote ->> 'return_fee_sen')::int,
      v_trip ->> 'flight_number', (v_trip ->> 'flight_arrives_at')::timestamptz, v_trip ->> 'return_flight_number'
    );
    insert into public.occupancy (vehicle_id, period, kind, booking_id, expires_at)
    values (p_vehicle_id, v_period, 'hold', v_booking_id, v_expires);
  exception when exclusion_violation then
    -- the car is taken for the period; the booking insert above is rolled back with it
    raise exception 'UNAVAILABLE';
  end;

  if p_mode = 'request' then
    -- As create_vehicle_request: the host is told (the address is resolved when the email is sent), and it is audited.
    select * into v_booking from public.bookings where id = v_booking_id;

    insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id)
    values (
      'host_request_received:' || v_booking.id, 'host',
      coalesce((select p.locale from public.hosts h join public.profiles p on p.id = h.user_id where h.id = v_booking.host_id), 'ms'),
      'host_request_received', v_booking.id
    )
    on conflict (dedupe_key) do nothing;

    insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
    values (p_renter_id, 'renter', 'request.created', v_booking.id, 'booking', v_booking.id::text,
            jsonb_build_object('vehicle_id', p_vehicle_id, 'starts_at', p_starts_at, 'ends_at', p_ends_at,
                               'host_respond_by', v_booking.host_respond_by));
  end if;

  return jsonb_build_object(
    'booking_id', v_booking_id,
    'reference', v_reference,
    'hold_expires_at', v_expires,
    'hold_minutes', v_settings.hold_minutes,
    'quote', v_quote,
    'host_respond_by', v_respond_by
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- The new functions are the server's only.
-- ---------------------------------------------------------------------------
revoke all on function public.trip_fees(uuid, jsonb, timestamptz) from public, anon, authenticated;
revoke all on function public.quote_trip(uuid, timestamptz, timestamptz, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.book_vehicle(uuid, timestamptz, timestamptz, text, text, text, text, uuid, text, text, jsonb, int) from public, anon, authenticated;
grant execute on function public.trip_fees(uuid, jsonb, timestamptz) to service_role;
grant execute on function public.quote_trip(uuid, timestamptz, timestamptz, uuid, jsonb) to service_role;
grant execute on function public.book_vehicle(uuid, timestamptz, timestamptz, text, text, text, text, uuid, text, text, jsonb, int) to service_role;

-- ---------------------------------------------------------------------------
-- host_bookings gains the trip at the end: both places, the distances and fees,
-- and the flights. The renter's address shows only once the booking is
-- confirmed, as the phone does. Everything before is as it was; the view keeps
-- its options and grants.
-- ---------------------------------------------------------------------------
create or replace view public.host_bookings with (security_barrier = true) as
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
  case when b.status = 'confirmed' then b.customer_phone end as customer_phone,
  (
    b.status = 'confirmed'
    and b.payment_status in ('paid', 'partially_refunded')
    and exists (select 1 from public.booking_drivers bd where bd.booking_id = b.id)
    and not exists (
      select 1
      from public.booking_drivers bd
      join public.drivers d on d.id = bd.driver_id
      where bd.booking_id = b.id
        and (
          d.status <> 'approved'
          or d.licence_expiry is null
          or d.licence_expiry < (b.ends_at at time zone 'Asia/Kuala_Lumpur')::date
        )
    )
    and exists (select 1 from public.agreements a where a.booking_id = b.id and a.status = 'signed')
  ) as ready_for_pickup,
  b.handover_refused_at,
  b.handover_refused_note,
  b.commission_sen,
  b.host_earnings_sen,
  b.approval_status,
  b.host_respond_by,
  b.pay_by,
  b.pickup_place,
  b.return_place,
  case when b.status = 'confirmed' then b.pickup_address end as pickup_address,
  case when b.status = 'confirmed' then b.return_address end as return_address,
  b.pickup_distance_m,
  b.return_distance_m,
  b.pickup_fee_sen,
  b.return_fee_sen,
  b.flight_number,
  b.flight_arrives_at,
  b.return_flight_number
from public.bookings b
where b.host_id = public.current_host_id();
