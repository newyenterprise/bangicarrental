-- Bangi Car Rental: charge the total.
-- The renter now pays the rental, the service fee and the deposit in one
-- payment, so a payment confirms a booking only when it is the booking's
-- total_sen. A booking made before fees has total_sen = rental_total_sen and
-- its deposit taken in person, so it is still confirmed for its rental alone.
-- When the deposit was paid online it is recorded in the deposit ledger.

-- ---------------------------------------------------------------------------
-- Records a verified successful payment. Same as before, with three changes:
-- the amount is checked against the booking's total, a deposit paid online is
-- recorded as collected (once, however often the payment replays), and the
-- payment's audit entry names the deposit collected with it.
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
-- record_payment_success is replaced in place, so its grants (service_role only) carry over.
