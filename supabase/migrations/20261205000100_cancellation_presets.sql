-- Bangi Car Rental: cancellation presets.
-- Each car has a cancellation rule, one of three presets whose numbers the
-- admin sets. A booking copies the rule it was quoted under, so a later change
-- to the car or to the settings never touches a booking already made. The
-- columns that settle a cancellation are added here and used by later changes.

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
-- Each preset: refund tiers (the refund percentage while at least hours_before
-- remain before pickup, largest first) and the percentage after the last tier.
-- The admin's save checks the numbers in full; the database checks the shape.
alter table public.app_settings
  add column cancellation_presets jsonb not null default '{"flexible":{"tiers":[{"hours_before":24,"refund_pct":100}],"after_pct":0},"moderate":{"tiers":[{"hours_before":72,"refund_pct":100}],"after_pct":50},"strict":{"tiers":[{"hours_before":168,"refund_pct":100},{"hours_before":72,"refund_pct":50}],"after_pct":0}}'::jsonb
    check (jsonb_typeof(cancellation_presets) = 'object'),
  add column host_cancel_penalty_sen int not null default 5000 check (host_cancel_penalty_sen >= 0),
  add column host_cancel_flag_count int not null default 3 check (host_cancel_flag_count >= 1),
  add column host_cancel_flag_days int not null default 90 check (host_cancel_flag_days >= 1),
  add column no_show_wait_minutes int not null default 120 check (no_show_wait_minutes >= 0);

-- ---------------------------------------------------------------------------
-- The car's rule, and the booking's copy of it
-- ---------------------------------------------------------------------------
alter table public.vehicles
  add column cancellation_preset text not null default 'moderate' check (cancellation_preset in ('flexible', 'moderate', 'strict'));

-- cancellation_policy is { preset, tiers, after_pct } as quoted; it is empty on
-- a booking made before presets existed. The other three are filled in when a
-- cancellation is settled.
alter table public.bookings
  add column cancellation_policy jsonb,
  add column cancelled_by text check (cancelled_by in ('renter', 'host', 'admin', 'no_show', 'system')),
  add column cancellation_outcome jsonb,
  add column cancellation_settled_at timestamptz;

-- ---------------------------------------------------------------------------
-- The quote carries the car's cancellation rule, and the hold stores it on the
-- booking. Both functions are replaced in place (same argument lists), so
-- their grants (service_role only) carry over.
-- ---------------------------------------------------------------------------
create or replace function public.quote_vehicle(
  p_vehicle_id uuid,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_renter_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_vehicle public.vehicles;
  v_model public.vehicle_models;
  v_host public.hosts;
  v_settings public.app_settings;
  v_days int;
  v_return_date date;
  v_rental_total int;
  v_service_fee int;
  v_commission_pct numeric(5,2);
  v_commission int;
  v_policy jsonb;
begin
  select * into v_settings from public.app_settings where id = 1;

  select * into v_vehicle from public.vehicles where id = p_vehicle_id;
  if not found or v_vehicle.listing_status <> 'listed' or v_vehicle.daily_rate_sen <= 0 then
    raise exception 'VEHICLE_NOT_BOOKABLE';
  end if;
  select * into v_host from public.hosts where id = v_vehicle.host_id;
  select * into v_model from public.vehicle_models where id = v_vehicle.model_id;
  if v_host.status <> 'approved' or v_model.status = 'hidden' then
    raise exception 'VEHICLE_NOT_BOOKABLE';
  end if;

  -- Community cars open for booking with one switch; the business's own cars never wait for it.
  if not v_host.is_business and not v_settings.community_bookings_enabled then
    raise exception 'COMMUNITY_CLOSED';
  end if;
  if p_renter_id is not null and p_renter_id = v_host.user_id then
    raise exception 'OWN_VEHICLE';
  end if;

  if p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at then
    raise exception 'INVALID_PERIOD';
  end if;
  if p_starts_at < now() + make_interval(hours => v_settings.lead_time_hours) then
    raise exception 'LEAD_TIME';
  end if;
  v_days := public.rental_days(p_starts_at, p_ends_at);
  if v_days > v_settings.max_rental_days then
    raise exception 'TOO_LONG';
  end if;

  -- The car must still be roadworthy and insured on the day it is returned.
  v_return_date := (p_ends_at at time zone 'Asia/Kuala_Lumpur')::date;
  if v_return_date > v_vehicle.road_tax_expiry or v_return_date > v_vehicle.insurance_expiry then
    raise exception 'DOCS_EXPIRE';
  end if;

  -- A percentage of an amount is rounded to the nearest sen, a half sen up.
  -- A host's own commission rate wins over the setting (the business's is 0).
  v_rental_total := v_days * v_vehicle.daily_rate_sen;
  v_service_fee := round(v_rental_total * v_settings.renter_fee_pct / 100)::int;
  v_commission_pct := coalesce(v_host.commission_pct, v_settings.host_commission_pct);
  v_commission := round(v_rental_total * v_commission_pct / 100)::int;

  -- The cancellation rule is the car's preset, with the numbers the settings give that preset now.
  v_policy := jsonb_build_object('preset', v_vehicle.cancellation_preset)
    || coalesce(v_settings.cancellation_presets -> v_vehicle.cancellation_preset, '{}'::jsonb);

  -- trim_scale keeps the rates plain JSON numbers (5, not 5.00).
  return jsonb_build_object(
    'model_id', v_model.id,
    'model_name', v_model.name,
    'vehicle_id', v_vehicle.id,
    'host_id', v_vehicle.host_id,
    'starts_at', p_starts_at,
    'ends_at', p_ends_at,
    'days', v_days,
    'daily_rate_sen', v_vehicle.daily_rate_sen,
    'rental_total_sen', v_rental_total,
    'deposit_sen', v_vehicle.deposit_sen,
    'prep_buffer_minutes', v_vehicle.prep_buffer_minutes,
    'rounding', 'partial_day_rounds_up',
    'currency', 'myr',
    'service_fee_pct', trim_scale(v_settings.renter_fee_pct),
    'service_fee_sen', v_service_fee,
    'commission_pct', trim_scale(v_commission_pct),
    'commission_sen', v_commission,
    'host_earnings_sen', v_rental_total - v_commission,
    'deposit_online', true,
    'total_sen', v_rental_total + v_service_fee + v_vehicle.deposit_sen,
    'cancellation_policy', v_policy
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Atomically creates a pending booking plus a hold on the car, storing the
-- quoted fees and total on the booking.
-- ---------------------------------------------------------------------------
create or replace function public.create_vehicle_hold(
  p_vehicle_id uuid,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_name text,
  p_email text,
  p_phone text,
  p_locale text,
  p_renter_id uuid,
  p_cancellation_terms text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_quote jsonb;
  v_settings public.app_settings;
  v_booking_id uuid := gen_random_uuid();
  v_reference text;
  v_expires timestamptz;
  v_period tstzrange;
  v_pending int;
begin
  if coalesce(trim(p_name), '') = '' or coalesce(trim(p_email), '') = '' or coalesce(trim(p_phone), '') = '' then
    raise exception 'INVALID_CONTACT';
  end if;
  v_quote := public.quote_vehicle(p_vehicle_id, p_starts_at, p_ends_at, p_renter_id);
  select * into v_settings from public.app_settings where id = 1;

  select count(*) into v_pending
  from public.bookings
  where lower(customer_email) = lower(trim(p_email)) and status = 'pending_payment';
  if v_pending >= 2 then
    raise exception 'TOO_MANY_HOLDS';
  end if;

  -- The hold outlives the payment session by a short margin so the session is
  -- always closed (and reconciled) before the car is released.
  v_expires := now() + make_interval(mins => v_settings.hold_minutes + 3);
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
      total_sen, deposit_online, cancellation_policy, quote, hold_expires_at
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
      v_expires
    );
    insert into public.occupancy (vehicle_id, period, kind, booking_id, expires_at)
    values (p_vehicle_id, v_period, 'hold', v_booking_id, v_expires);
  exception when exclusion_violation then
    -- the car is taken for the period; the booking insert above is rolled back with it
    raise exception 'UNAVAILABLE';
  end;

  return jsonb_build_object(
    'booking_id', v_booking_id,
    'reference', v_reference,
    'hold_expires_at', v_expires,
    'hold_minutes', v_settings.hold_minutes,
    'quote', v_quote
  );
end;
$$;
