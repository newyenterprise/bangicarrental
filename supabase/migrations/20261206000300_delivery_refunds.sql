-- Bangi Car Rental: delivery fees in refunds (stage 3).
--
-- A booking's delivery fees (pickup_fee_sen and return_fee_sen) are refunded
-- under the existing 'rental' purpose: a cancellation always gives them back,
-- and the admin may refund them by hand. Adding a purpose would change a
-- check constraint, so the rental cap grows instead.
--
-- request_booking_refund is replaced in place with the same arguments, so its
-- grants (the service role only) stay as they are. It is the definition of
-- 20261204000300_refund_purposes.sql with one change: the rental is capped at
-- rental_total_sen + pickup_fee_sen + return_fee_sen, less the rental refunds
-- that have not failed. All the refunds together still never exceed what was
-- received.
--
-- sync_refund_totals is replaced in place too (at the end): the payment is
-- refunded once the rental, both delivery fees and the service fee are back.

-- ---------------------------------------------------------------------------
-- Admin: reserve a refund of one part of the payment. Counting refunds that
-- have not failed, the rental (with its delivery fees) is capped at
-- rental_total_sen + pickup_fee_sen + return_fee_sen, the service fee at
-- service_fee_sen and the deposit at deposit_sen less its deductions and any
-- deposit returned by hand (not by a refund); all of them together never
-- exceed what was received. The booking row lock plus the unique idempotency
-- key stop double clicks and concurrent requests over-refunding.
-- ---------------------------------------------------------------------------
create or replace function public.request_booking_refund(
  p_booking_id uuid,
  p_purpose text,
  p_amount_sen int,
  p_reason text,
  p_idempotency_key text,
  p_actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_payment public.payments;
  v_existing public.refunds;
  v_received int;
  v_committed int;
  v_committed_all int;
  v_deducted int;
  v_cap int;
  v_refund_id uuid;
begin
  if p_purpose is null or p_purpose not in ('rental', 'service_fee', 'deposit') then
    raise exception 'INVALID_PURPOSE';
  end if;
  if p_amount_sen is null or p_amount_sen <= 0 then
    raise exception 'INVALID_AMOUNT';
  end if;
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'REASON_REQUIRED';
  end if;
  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'NOT_FOUND';
  end if;

  select * into v_existing from public.refunds where idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('refund_id', v_existing.id, 'duplicate', true, 'status', v_existing.status,
                              'payment_id', v_existing.payment_id);
  end if;

  if p_purpose = 'deposit' and not v_booking.deposit_online then
    raise exception 'NOT_ONLINE_DEPOSIT';
  end if;

  select * into v_payment from public.payments
    where booking_id = p_booking_id and status = 'succeeded'
    order by paid_at desc limit 1;
  if not found then
    raise exception 'NO_PAYMENT';
  end if;
  select coalesce(sum(amount_sen), 0) into v_received
    from public.payments where booking_id = p_booking_id and status = 'succeeded';

  select coalesce(sum(amount_sen) filter (where purpose = p_purpose), 0), coalesce(sum(amount_sen), 0)
    into v_committed, v_committed_all
    from public.refunds where booking_id = p_booking_id and status <> 'failed';

  if p_purpose = 'rental' then
    -- The delivery fees come back as part of the rental (stage 3).
    v_cap := v_booking.rental_total_sen + v_booking.pickup_fee_sen + v_booking.return_fee_sen;
  elsif p_purpose = 'service_fee' then
    v_cap := v_booking.service_fee_sen;
  else
    -- Deductions, and deposit returned by hand: a 'returned' row a refund made is counted as that refund.
    select coalesce(sum(amount_sen), 0) into v_deducted
      from public.deposit_transactions
      where booking_id = p_booking_id
        and (kind = 'deduction'
             or (kind = 'returned' and coalesce(idempotency_key, '') not like 'deposit-refund:%'));
    v_cap := v_booking.deposit_sen - v_deducted;
  end if;

  if v_committed + p_amount_sen > v_cap or v_committed_all + p_amount_sen > v_received then
    raise exception 'EXCEEDS_PAID';
  end if;

  insert into public.refunds (booking_id, payment_id, purpose, amount_sen, reason, idempotency_key, requested_by)
  values (p_booking_id, v_payment.id, p_purpose, p_amount_sen, trim(p_reason), p_idempotency_key, p_actor)
  returning id into v_refund_id;

  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (p_actor, case when p_actor is null then 'system' else 'admin' end, 'refund.requested', p_booking_id, 'refund', v_refund_id::text,
          jsonb_build_object('amount_sen', p_amount_sen, 'purpose', p_purpose, 'reason', trim(p_reason)));

  return jsonb_build_object('refund_id', v_refund_id, 'duplicate', false, 'status', 'pending',
                            'payment_id', v_payment.id, 'provider', v_payment.provider,
                            'payment_intent_id', v_payment.payment_intent_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Recomputes the refunded total and the payment status. Replaced in place
-- (same signature, so its service_role-only grant carries over; it is
-- restated below). It is the definition of 20261204000300_refund_purposes.sql
-- with one change: since the rental purpose also carries the delivery fees,
-- the payment is refunded once the rental, both delivery fees and the service
-- fee are all back. Before, a rental refund of one KLIA leg on a short rental
-- could reach rental + service fee and mark the payment refunded while the
-- booking still stood. refunded_sen counts the rental (with its delivery fees)
-- and the service fee only: a returned deposit is the renter's own money
-- coming back and never changes the payment status. The payment is also
-- refunded when everything received has gone back (a payment short of the
-- total).
-- ---------------------------------------------------------------------------
create or replace function public.sync_refund_totals(p_booking_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_refunded int;
  v_refunded_all int;
  v_received int;
begin
  perform 1 from public.bookings where id = p_booking_id for update;
  select coalesce(sum(amount_sen) filter (where purpose in ('rental', 'service_fee')), 0), coalesce(sum(amount_sen), 0)
    into v_refunded, v_refunded_all
    from public.refunds where booking_id = p_booking_id and status = 'succeeded';
  select coalesce(sum(amount_sen), 0) into v_received
    from public.payments where booking_id = p_booking_id and status = 'succeeded';
  update public.bookings
    set refunded_sen = v_refunded,
        payment_status = case
          when v_refunded <= 0 then payment_status
          when v_refunded >= rental_total_sen + pickup_fee_sen + return_fee_sen + service_fee_sen then 'refunded'
          when v_received > 0 and v_refunded_all >= v_received then 'refunded'
          when payment_status = 'needs_attention' then 'needs_attention'
          else 'partially_refunded'
        end,
        updated_at = now()
    where id = p_booking_id;
end;
$$;

-- Only the service role (server-side code) may execute it, as before.
revoke all on function public.sync_refund_totals(uuid) from public, anon, authenticated;
grant execute on function public.sync_refund_totals(uuid) to service_role;
