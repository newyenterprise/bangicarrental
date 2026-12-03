-- Bangi Car Rental: booking one specific car.
-- A renter now books a car, not a car type: price, deposit and turnaround buffer
-- come from the vehicle, and the booking belongs to the car's host (the trigger
-- bookings_set_host fills bookings.host_id). quote_rental, model_is_available and
-- create_booking_hold stay until the site stops calling them.

-- Server-derived quote for one car. Raises a short machine-readable code when the
-- car cannot be booked for the period; the codes are checked in this order.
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

  return jsonb_build_object(
    'model_id', v_model.id,
    'model_name', v_model.name,
    'vehicle_id', v_vehicle.id,
    'host_id', v_vehicle.host_id,
    'starts_at', p_starts_at,
    'ends_at', p_ends_at,
    'days', v_days,
    'daily_rate_sen', v_vehicle.daily_rate_sen,
    'rental_total_sen', v_days * v_vehicle.daily_rate_sen,
    'deposit_sen', v_vehicle.deposit_sen,
    'prep_buffer_minutes', v_vehicle.prep_buffer_minutes,
    'rounding', 'partial_day_rounds_up',
    'currency', 'myr'
  );
end;
$$;

-- Advisory availability for the public site. The hold below is what actually secures the car.
create or replace function public.vehicle_is_available(
  p_vehicle_id uuid,
  p_starts_at timestamptz,
  p_ends_at timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.vehicles v
    join public.vehicle_models m on m.id = v.model_id
    join public.hosts h on h.id = v.host_id
    where v.id = p_vehicle_id
      and v.listing_status = 'listed'
      and v.daily_rate_sen > 0
      and h.status = 'approved'
      and m.status <> 'hidden'
      and not exists (
        select 1 from public.occupancy o
        where o.vehicle_id = v.id
          and o.period && tstzrange(p_starts_at, p_ends_at + make_interval(mins => v.prep_buffer_minutes), '[)')
      )
  );
$$;

-- Atomically creates a pending booking plus a hold on the car.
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
      deposit_status, days, daily_rate_sen, rental_total_sen, deposit_sen, quote, hold_expires_at
    ) values (
      v_booking_id, v_reference, p_renter_id, trim(p_name), lower(trim(p_email)), trim(p_phone),
      case when p_locale = 'en' then 'en' else 'ms' end, 'online',
      (v_quote ->> 'model_id')::uuid, p_vehicle_id, p_starts_at, p_ends_at, 'pending_payment', 'unpaid',
      case when (v_quote ->> 'deposit_sen')::int > 0 then 'due' else 'not_required' end,
      (v_quote ->> 'days')::int, (v_quote ->> 'daily_rate_sen')::int,
      (v_quote ->> 'rental_total_sen')::int, (v_quote ->> 'deposit_sen')::int,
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

-- Records a verified successful payment. Idempotent: replays return 'already_paid'
-- and never create a second confirmation email. If the car can no longer be
-- secured the payment is recorded and flagged for a refund; it is never
-- silently confirmed as a double booking. A payment is still confirmed when the
-- car was paused or its host suspended in the meantime: the renter has paid, so
-- the booking stands and the admin is told. The buffer comes from the vehicle.
create or replace function public.record_payment_success(
  p_booking_id uuid,
  p_checkout_session_id text,
  p_payment_intent_id text,
  p_amount_sen int,
  p_method text default null,
  p_receipt_url text default null,
  p_livemode boolean default false
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_vehicle public.vehicles;
  v_host public.hosts;
  v_secured boolean := false;
  v_reason text;
begin
  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    return 'not_found';
  end if;

  insert into public.payments (
    booking_id, provider, checkout_session_id, payment_intent_id, amount_sen,
    status, method, receipt_url, livemode, paid_at
  ) values (
    p_booking_id, 'stripe', p_checkout_session_id, p_payment_intent_id, p_amount_sen,
    'succeeded', p_method, p_receipt_url, p_livemode, now()
  )
  on conflict (checkout_session_id) do update set
    status = 'succeeded',
    payment_intent_id = coalesce(excluded.payment_intent_id, public.payments.payment_intent_id),
    amount_sen = excluded.amount_sen,
    method = coalesce(excluded.method, public.payments.method),
    receipt_url = coalesce(excluded.receipt_url, public.payments.receipt_url),
    livemode = excluded.livemode,
    paid_at = coalesce(public.payments.paid_at, now());

  if v_booking.payment_status in ('paid', 'partially_refunded', 'refunded') then
    return 'already_paid';
  end if;
  if v_booking.payment_status = 'needs_attention' then
    return 'needs_attention';
  end if;

  if v_booking.status = 'cancelled' then
    v_reason := 'paid_after_cancellation';
  elsif p_amount_sen <> v_booking.rental_total_sen then
    v_reason := 'amount_mismatch';
  else
    update public.occupancy set kind = 'booking', expires_at = null where booking_id = p_booking_id;
    if found then
      v_secured := true;
    else
      -- the hold was already released (late payment): try to take the car back
      select * into v_vehicle from public.vehicles where id = v_booking.vehicle_id;
      begin
        insert into public.occupancy (vehicle_id, period, kind, booking_id)
        values (
          v_booking.vehicle_id,
          tstzrange(v_booking.starts_at,
                    v_booking.ends_at + make_interval(mins => coalesce(v_vehicle.prep_buffer_minutes, 0)), '[)'),
          'booking', p_booking_id
        );
        v_secured := true;
      exception when exclusion_violation then
        v_reason := 'late_payment_unit_taken';
      end;
    end if;
  end if;

  if not v_secured then
    update public.bookings
      set payment_status = 'needs_attention', attention_reason = v_reason,
          paid_at = now(), updated_at = now()
      where id = p_booking_id;
    insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id, data)
    values
      ('payment_attention_admin:' || p_booking_id, 'admin', 'ms', 'admin_payment_attention', p_booking_id,
       jsonb_build_object('reason', v_reason)),
      ('payment_attention_renter:' || p_booking_id, v_booking.customer_email, v_booking.locale,
       'payment_attention', p_booking_id, '{}'::jsonb)
    on conflict (dedupe_key) do nothing;
    insert into public.audit_log (actor_role, action, booking_id, entity_type, entity_id, metadata)
    values ('system', 'payment.needs_attention', p_booking_id, 'booking', p_booking_id::text,
            jsonb_build_object('reason', v_reason, 'amount_sen', p_amount_sen));
    return 'needs_attention';
  end if;

  update public.bookings
    set status = 'confirmed', payment_status = 'paid', attention_reason = null,
        paid_at = now(), hold_expires_at = null, updated_at = now()
    where id = p_booking_id;

  insert into public.drivers (booking_id, is_primary, full_name, phone)
  select p_booking_id, true, v_booking.customer_name, v_booking.customer_phone
  where not exists (select 1 from public.drivers where booking_id = p_booking_id and is_primary);

  select * into v_vehicle from public.vehicles where id = v_booking.vehicle_id;
  select * into v_host from public.hosts where id = v_booking.host_id;

  insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id)
  values
    ('payment_confirmed:' || p_booking_id, v_booking.customer_email, v_booking.locale, 'payment_confirmed', p_booking_id),
    ('admin_booking_paid:' || p_booking_id, 'admin', 'ms', 'admin_booking_paid', p_booking_id)
  on conflict (dedupe_key) do nothing;

  -- The host is told in their own language; the address is resolved when the email is sent.
  insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id)
  values (
    'host_booking_paid:' || p_booking_id, 'host',
    coalesce((select p.locale from public.profiles p where p.id = v_host.user_id), 'ms'),
    'host_booking_paid', p_booking_id
  )
  on conflict (dedupe_key) do nothing;

  if v_vehicle.listing_status <> 'listed' or v_host.status <> 'approved' then
    insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id, data)
    values (
      'admin_booking_on_unlisted_car:' || p_booking_id, 'admin', 'ms', 'admin_booking_on_unlisted_car', p_booking_id,
      jsonb_build_object('listing_status', v_vehicle.listing_status, 'host_status', v_host.status)
    )
    on conflict (dedupe_key) do nothing;
  end if;

  insert into public.audit_log (actor_role, action, booking_id, entity_type, entity_id, metadata)
  values ('system', 'payment.succeeded', p_booking_id, 'booking', p_booking_id::text,
          jsonb_build_object('amount_sen', p_amount_sen, 'livemode', p_livemode));
  return 'paid';
end;
$$;

-- Only the service role (server-side code) may execute the new functions.
-- record_payment_success is replaced in place, so its grants carry over.
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.quote_vehicle(uuid, timestamptz, timestamptz, uuid)',
    'public.vehicle_is_available(uuid, timestamptz, timestamptz)',
    'public.create_vehicle_hold(uuid, timestamptz, timestamptz, text, text, text, text, uuid, text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end;
$$;
