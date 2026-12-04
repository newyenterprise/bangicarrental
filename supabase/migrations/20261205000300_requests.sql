-- Bangi Car Rental: request-first booking.
-- A car takes bookings in one of two ways. 'instant': the renter holds the
-- dates and pays at once (as before). 'request': the renter asks, the dates
-- are held without payment while the host answers, and the renter pays only
-- after the host accepts. The host has host_response_hours to answer (no
-- answer is a lapse); after acceptance the renter has payment_window_hours to
-- pay. Both end no later than the lead time before pickup.
--
-- A request is a pending_payment booking with a hold in occupancy, as an
-- instant hold is; only the hold's end differs. So the existing hold expiry
-- (reconcileExpiredHolds calling release_booking_hold) frees the dates of a
-- request that lapsed, was declined or was accepted and never paid. A
-- decline or a lapse also frees them at once when no checkout was ever made.
--
-- This file keeps every row it finds: each change is a new column, a new
-- function, a function replaced in place with the same arguments, or the
-- host view with columns added at the end.

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
alter table public.app_settings
  add column host_response_hours int not null default 12 check (host_response_hours between 1 and 72),
  add column payment_window_hours int not null default 12 check (payment_window_hours between 1 and 72);

-- ---------------------------------------------------------------------------
-- The car's booking mode, and the request's answer on the booking
-- ---------------------------------------------------------------------------
alter table public.vehicles
  add column booking_mode text not null default 'instant' check (booking_mode in ('instant', 'request'));

-- approval_status is 'not_required' on an instant booking (and every booking
-- made before requests existed). host_respond_by is when an unanswered
-- request lapses; pay_by is when an accepted request's payment window closes.
alter table public.bookings
  add column approval_status text not null default 'not_required'
    check (approval_status in ('not_required', 'pending', 'accepted', 'declined', 'lapsed')),
  add column host_respond_by timestamptz,
  add column pay_by timestamptz;

create index bookings_pending_requests_idx on public.bookings (host_respond_by) where approval_status = 'pending';

-- ---------------------------------------------------------------------------
-- The quote names the car's booking mode, so the site shows the right button.
-- Otherwise as before (replaced in place: same arguments, grants carry over).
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
    'cancellation_policy', v_policy,
    'booking_mode', v_vehicle.booking_mode
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- What an instant hold and a request share: a pending booking with the quoted
-- fees, total and cancellation rule, plus a hold on the car. p_mode is the
-- car's booking mode the caller expects ('instant' or 'request'). An instant
-- hold ends a few minutes after the payment session; a request's hold ends
-- when the host's answer is due. Called only by create_vehicle_hold and
-- create_vehicle_request.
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
    -- The host answers within host_response_hours, and never later than the lead time before pickup.
    v_respond_by := least(
      now() + make_interval(hours => v_settings.host_response_hours),
      p_starts_at - make_interval(hours => v_settings.lead_time_hours)
    );
    if v_respond_by <= now() then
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
-- An instant hold, as before; a car that takes requests is refused with
-- REQUEST_ONLY. Replaced in place (same arguments, grants carry over).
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
begin
  return public.place_vehicle_booking(
    p_vehicle_id, p_starts_at, p_ends_at, p_name, p_email, p_phone, p_locale, p_renter_id,
    p_cancellation_terms, 'instant'
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- A request: the booking and its hold as for an instant hold, waiting for the
-- host's answer until host_respond_by, with no payment. An instant car is
-- refused with INSTANT_ONLY; TOO_LATE_TO_REQUEST when no time is left to
-- answer. The host is told (the address is resolved when the email is sent).
-- Returns what create_vehicle_hold returns, plus host_respond_by.
-- ---------------------------------------------------------------------------
create or replace function public.create_vehicle_request(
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
  v_result jsonb;
  v_booking public.bookings;
begin
  v_result := public.place_vehicle_booking(
    p_vehicle_id, p_starts_at, p_ends_at, p_name, p_email, p_phone, p_locale, p_renter_id,
    p_cancellation_terms, 'request'
  );
  select * into v_booking from public.bookings where id = (v_result ->> 'booking_id')::uuid;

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

  return v_result || jsonb_build_object('host_respond_by', v_booking.host_respond_by);
end;
$$;

-- ---------------------------------------------------------------------------
-- The host's (or an admin's) answer to a request. p_actor must be the user of
-- the car's host (an approved host) or an admin, else NOT_ALLOWED. The booking
-- row is locked, so of two answers at once one wins and the other is
-- 'too_late'. Returns 'accepted', 'declined' or 'too_late' (already answered,
-- lapsed, no longer pending, past host_respond_by, or no payment window left
-- before pickup).
--
-- Accept: the renter has until pay_by to pay, and the hold lasts until then.
-- Decline: the hold is due at once; with no checkout ever made it is released
-- here, so the dates are free straight away. With a checkout, the hold expiry
-- closes the checkout before releasing it, as for any hold.
-- ---------------------------------------------------------------------------
create or replace function public.respond_to_request(p_booking_id uuid, p_accept boolean, p_actor uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_settings public.app_settings;
  v_host public.hosts;
  v_admin boolean;
  v_pay_by timestamptz;
begin
  if p_accept is null then
    raise exception 'INVALID_ANSWER';
  end if;
  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'NOT_FOUND';
  end if;

  select h.* into v_host from public.vehicles v join public.hosts h on h.id = v.host_id where v.id = v_booking.vehicle_id;
  v_admin := exists (select 1 from public.profiles where id = p_actor and role = 'admin');
  if not v_admin and not (p_actor is not null and v_host.user_id = p_actor and v_host.status = 'approved') then
    raise exception 'NOT_ALLOWED';
  end if;

  if v_booking.approval_status <> 'pending' or v_booking.status <> 'pending_payment' or v_booking.host_respond_by <= now() then
    return 'too_late';
  end if;

  if p_accept then
    select * into v_settings from public.app_settings where id = 1;
    v_pay_by := least(
      now() + make_interval(hours => v_settings.payment_window_hours),
      v_booking.starts_at - make_interval(hours => v_settings.lead_time_hours)
    );
    if v_pay_by <= now() then
      -- The lead time grew since the request: no time is left to pay.
      return 'too_late';
    end if;
    update public.bookings
      set approval_status = 'accepted', pay_by = v_pay_by, hold_expires_at = v_pay_by, updated_at = now()
      where id = p_booking_id;
    update public.occupancy set expires_at = v_pay_by where booking_id = p_booking_id and kind = 'hold';
    insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id)
    values ('request_accepted:' || p_booking_id, v_booking.customer_email, v_booking.locale, 'request_accepted', p_booking_id)
    on conflict (dedupe_key) do nothing;
  else
    update public.bookings
      set approval_status = 'declined', hold_expires_at = now(), updated_at = now()
      where id = p_booking_id;
    update public.occupancy set expires_at = now() where booking_id = p_booking_id and kind = 'hold';
    insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id)
    values ('request_declined:' || p_booking_id, v_booking.customer_email, v_booking.locale, 'request_declined', p_booking_id)
    on conflict (dedupe_key) do nothing;
  end if;

  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (p_actor, case when v_admin then 'admin' else 'host' end,
          case when p_accept then 'request.accepted' else 'request.declined' end,
          p_booking_id, 'booking', p_booking_id::text,
          case when p_accept then jsonb_build_object('pay_by', v_pay_by) else '{}'::jsonb end);

  if not p_accept and not exists (
    select 1 from public.payments where booking_id = p_booking_id and checkout_session_id is not null
  ) then
    perform public.release_booking_hold(p_booking_id, 'expired');
  end if;

  return case when p_accept then 'accepted' else 'declined' end;
end;
$$;

-- ---------------------------------------------------------------------------
-- Marks every request still unanswered at host_respond_by as lapsed and tells
-- the renter and the host. It does not need the hold to be there still: when
-- the hold expiry ran first (the booking is already expired) the request is
-- lapsed all the same. A request still holding the car with no checkout ever
-- made is released here; any other is left to the hold expiry. A request on a
-- booking cancelled meanwhile is left as it is. Returns how many lapsed.
-- ---------------------------------------------------------------------------
create or replace function public.lapse_requests()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_count int := 0;
begin
  for v_booking in
    select * from public.bookings
    where approval_status = 'pending'
      and host_respond_by <= now()
      and status in ('pending_payment', 'expired')
    order by host_respond_by
    for update skip locked
  loop
    update public.bookings set approval_status = 'lapsed', updated_at = now() where id = v_booking.id;

    insert into public.email_outbox (dedupe_key, to_email, locale, template, booking_id)
    values
      ('request_lapsed:' || v_booking.id, v_booking.customer_email, v_booking.locale, 'request_lapsed', v_booking.id),
      ('host_request_lapsed:' || v_booking.id, 'host',
       coalesce((select p.locale from public.hosts h join public.profiles p on p.id = h.user_id where h.id = v_booking.host_id), 'ms'),
       'host_request_lapsed', v_booking.id)
    on conflict (dedupe_key) do nothing;

    insert into public.audit_log (actor_role, action, booking_id, entity_type, entity_id, metadata)
    values ('system', 'request.lapsed', v_booking.id, 'booking', v_booking.id::text,
            jsonb_build_object('host_respond_by', v_booking.host_respond_by));

    if v_booking.status = 'pending_payment' and not exists (
      select 1 from public.payments where booking_id = v_booking.id and checkout_session_id is not null
    ) then
      perform public.release_booking_hold(v_booking.id, 'expired');
    end if;

    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- Records a verified successful payment. Same as before, with one change: a
-- payment for a request the host has not accepted (still pending, declined
-- or lapsed) never confirms the booking. It is recorded and flagged for the
-- admin with the reason 'request_not_accepted', as a payment after a
-- cancellation is. Replaced in place (same arguments, grants carry over).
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

-- ---------------------------------------------------------------------------
-- The new functions are the server's only.
-- ---------------------------------------------------------------------------
revoke all on function public.place_vehicle_booking(uuid, timestamptz, timestamptz, text, text, text, text, uuid, text, text) from public, anon, authenticated;
revoke all on function public.create_vehicle_request(uuid, timestamptz, timestamptz, text, text, text, text, uuid, text) from public, anon, authenticated;
revoke all on function public.respond_to_request(uuid, boolean, uuid) from public, anon, authenticated;
revoke all on function public.lapse_requests() from public, anon, authenticated;
grant execute on function public.place_vehicle_booking(uuid, timestamptz, timestamptz, text, text, text, text, uuid, text, text) to service_role;
grant execute on function public.create_vehicle_request(uuid, timestamptz, timestamptz, text, text, text, text, uuid, text) to service_role;
grant execute on function public.respond_to_request(uuid, boolean, uuid) to service_role;
grant execute on function public.lapse_requests() to service_role;

-- ---------------------------------------------------------------------------
-- host_bookings gains three columns at the end: where a request stands, when
-- the host's answer is due and when the renter's payment window closes.
-- Everything before them is as it was; the view keeps its options and grants.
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
  b.pay_by
from public.bookings b
where b.host_id = public.current_host_id();
