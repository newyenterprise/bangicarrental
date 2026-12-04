-- Bangi Car Rental: room to answer and pay a request, and never undo an accepted one.
--
-- 1. A request leaves room for both steps. The host's answer is due no later
--    than two hours before the payment window must close (the lead time before
--    pickup), so a renter accepted at the last moment still has two hours to
--    pay. A request with less than an hour left to answer is refused.
-- 2. A hold is released by the expiry only if it is still due under the
--    booking's lock: a host who accepts between the expiry's listing and its
--    release extends the hold, and that extension stands.
-- 3. A payment for a request the host has not accepted, on a booking still
--    holding the car, releases the hold: the payment is flagged for the admin
--    and the dates are not left blocked with nothing to free them.
--
-- Every function here is replaced in place with the same arguments (grants
-- carry over) or is new.

-- ---------------------------------------------------------------------------
-- 1. As in 20261205000300, with the new answer deadline for a request:
--    least(now + host_response_hours, starts_at - lead_time_hours - 2 hours),
--    refused with TOO_LATE_TO_REQUEST when it is less than an hour away.
-- ---------------------------------------------------------------------------
create or replace function public.place_vehicle_booking(
  p_vehicle_id uuid,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_name text,
  p_email text,
  p_phone text,
  p_locale text,
  p_renter_id uuid,
  p_cancellation_terms text,
  p_mode text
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
  v_quote := public.quote_vehicle(p_vehicle_id, p_starts_at, p_ends_at, p_renter_id);
  select * into v_settings from public.app_settings where id = 1;

  if p_mode = 'instant' and v_quote ->> 'booking_mode' = 'request' then
    raise exception 'REQUEST_ONLY';
  end if;
  if p_mode = 'request' and v_quote ->> 'booking_mode' <> 'request' then
    raise exception 'INSTANT_ONLY';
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
      approval_status, host_respond_by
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
      v_respond_by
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

-- ---------------------------------------------------------------------------
-- 2. Releases a booking's hold only if it is still due. The booking row is
--    locked first (respond_to_request locks it too), then the hold must still
--    end before now. A hold extended since the caller listed it (a host
--    accepted the request) is left alone. Returns whether it was released.
--    Call only after the payment session is known to be closed, as for
--    release_booking_hold.
-- ---------------------------------------------------------------------------
create or replace function public.release_hold_if_due(p_booking_id uuid, p_payment_status text default 'expired')
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  perform 1 from public.bookings where id = p_booking_id for update;
  if not found then
    return false;
  end if;
  if not exists (
    select 1 from public.occupancy
    where booking_id = p_booking_id and kind = 'hold' and expires_at < now()
  ) then
    return false;
  end if;
  return public.release_booking_hold(p_booking_id, p_payment_status);
end;
$$;

revoke all on function public.release_hold_if_due(uuid, text) from public, anon, authenticated;
grant execute on function public.release_hold_if_due(uuid, text) to service_role;

-- ---------------------------------------------------------------------------
-- 3. As in 20261205000300, with one change: a payment for a request the host
--    has not accepted, on a booking still holding the car, also releases the
--    hold (the payment stays flagged 'needs_attention' for the admin).
-- ---------------------------------------------------------------------------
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
  elsif v_booking.approval_status in ('pending', 'declined', 'lapsed') then
    v_reason := 'request_not_accepted';
  elsif p_amount_sen <> v_booking.total_sen then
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
    -- A request nobody accepted does not keep the car: with the payment flagged, nothing
    -- else would free the dates (release_booking_hold keeps 'needs_attention').
    if v_reason = 'request_not_accepted' and v_booking.status = 'pending_payment' then
      perform public.release_booking_hold(p_booking_id, 'expired');
    end if;
    return 'needs_attention';
  end if;

  update public.bookings
    set status = 'confirmed', payment_status = 'paid', attention_reason = null,
        paid_at = now(), hold_expires_at = null, updated_at = now()
    where id = p_booking_id;

  -- The deposit came with the payment: it is held now, not due at pickup.
  if v_booking.deposit_online and v_booking.deposit_sen > 0 then
    insert into public.deposit_transactions (booking_id, kind, amount_sen, method, idempotency_key)
    values (p_booking_id, 'collected', v_booking.deposit_sen, 'online', 'deposit-online:' || p_booking_id)
    on conflict (idempotency_key) do nothing;
    update public.bookings set deposit_status = 'collected' where id = p_booking_id;
  end if;

  perform public.link_self_driver(p_booking_id);

  select * into v_vehicle from public.vehicles where id = v_booking.vehicle_id;
  select * into v_host from public.hosts where id = v_booking.host_id;

  insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id)
  values
    ('payment_confirmed:' || p_booking_id, v_booking.customer_email, v_booking.locale, 'payment_confirmed', p_booking_id),
    ('admin_booking_paid:' || p_booking_id, 'admin', 'ms', 'admin_booking_paid', p_booking_id)
  on conflict (dedupe_key) do nothing;

  -- A community host is told in their own language (the address is resolved when
  -- the email is sent). The business host is the admin, who is already told above.
  if not coalesce(v_host.is_business, false) then
    insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id)
    values (
      'host_booking_paid:' || p_booking_id, 'host',
      coalesce((select p.locale from public.profiles p where p.id = v_host.user_id), 'ms'),
      'host_booking_paid', p_booking_id
    )
    on conflict (dedupe_key) do nothing;
  end if;

  if v_vehicle.listing_status <> 'listed' or v_host.status <> 'approved' then
    insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id, data)
    values (
      'admin_booking_on_unlisted_car:' || p_booking_id, 'admin', 'ms', 'admin_booking_on_unlisted_car', p_booking_id,
      jsonb_build_object('listing_status', v_vehicle.listing_status, 'host_status', v_host.status)
    )
    on conflict (dedupe_key) do nothing;
  end if;

  -- deposit_sen: the deposit collected with this payment (0 when it is taken at pickup).
  insert into public.audit_log (actor_role, action, booking_id, entity_type, entity_id, metadata)
  values ('system', 'payment.succeeded', p_booking_id, 'booking', p_booking_id::text,
          jsonb_build_object('amount_sen', p_amount_sen, 'livemode', p_livemode,
                             'deposit_sen', case when v_booking.deposit_online then v_booking.deposit_sen else 0 end,
                             'deposit_online', v_booking.deposit_online));
  return 'paid';
end;
$$;
