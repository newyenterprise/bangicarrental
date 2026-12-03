-- Bangi Car Rental: money fixes found in the final review of the money release.
-- Every function here is either new (executable by the service role only) or
-- replaced in place with the same arguments, so its grants carry over. This file
-- keeps every row and every object it finds.

-- ---------------------------------------------------------------------------
-- Security deposit ledger entry. Replaced in place (same signature as in
-- 20261120000200). Unchanged for every kind and for a deposit taken in
-- person, with one addition: a deduction from a deposit paid online is capped
-- at what is left of it once the deposit refunds that have not failed (queued
-- or paid) and the deposit returned by hand are taken off, as
-- request_booking_refund caps a deposit refund. So a deduction can never take
-- money already promised back to the renter by a queued release.
-- ---------------------------------------------------------------------------
create or replace function public.record_deposit_transaction(
  p_booking_id uuid,
  p_kind text,
  p_amount_sen int,
  p_method text,
  p_reason text,
  p_idempotency_key text,
  p_actor uuid
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_collected int;
  v_out int;
  v_deducted int;
  v_refunding int;
begin
  if p_amount_sen is null or p_amount_sen <= 0 then
    raise exception 'INVALID_AMOUNT';
  end if;
  if p_kind not in ('collected', 'deduction', 'returned') then
    raise exception 'INVALID_KIND';
  end if;
  if p_kind = 'deduction' and coalesce(trim(p_reason), '') = '' then
    raise exception 'REASON_REQUIRED';
  end if;
  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'NOT_FOUND';
  end if;
  if exists (select 1 from public.deposit_transactions where idempotency_key = p_idempotency_key) then
    return 'duplicate';
  end if;

  select coalesce(sum(amount_sen) filter (where kind = 'collected'), 0),
         coalesce(sum(amount_sen) filter (where kind in ('deduction', 'returned')), 0)
    into v_collected, v_out
    from public.deposit_transactions where booking_id = p_booking_id;

  if p_kind = 'collected' then
    v_collected := v_collected + p_amount_sen;
  else
    if v_out + p_amount_sen > v_collected then
      raise exception 'EXCEEDS_COLLECTED';
    end if;
    if p_kind = 'deduction' and v_booking.deposit_online then
      -- Deductions, and deposit returned by hand: a 'returned' row a refund made is counted as that refund.
      select coalesce(sum(amount_sen), 0) into v_deducted
        from public.deposit_transactions
        where booking_id = p_booking_id
          and (kind = 'deduction'
               or (kind = 'returned' and coalesce(idempotency_key, '') not like 'deposit-refund:%'));
      select coalesce(sum(amount_sen), 0) into v_refunding
        from public.refunds
        where booking_id = p_booking_id and purpose = 'deposit' and status <> 'failed';
      if v_deducted + v_refunding + p_amount_sen > v_booking.deposit_sen then
        raise exception 'EXCEEDS_COLLECTED';
      end if;
    end if;
    v_out := v_out + p_amount_sen;
  end if;

  insert into public.deposit_transactions (booking_id, kind, amount_sen, method, reason, idempotency_key, recorded_by)
  values (p_booking_id, p_kind, p_amount_sen, p_method, nullif(trim(coalesce(p_reason, '')), ''), p_idempotency_key, p_actor);

  update public.bookings
    set deposit_status = case when v_collected > 0 and v_out >= v_collected then 'settled' else 'collected' end,
        updated_at = now()
    where id = p_booking_id;

  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (p_actor, 'admin', 'deposit.' || p_kind, p_booking_id, 'booking', p_booking_id::text,
          jsonb_build_object('amount_sen', p_amount_sen, 'method', p_method, 'reason', p_reason));
  return 'recorded';
end;
$$;

-- ---------------------------------------------------------------------------
-- After a booking is cancelled: a deposit paid online and still held is due
-- back now. Its release time is set to now and any hold is lifted, so the
-- scheduled task returns it through the normal release (card: refunded by
-- Stripe; Billplz or cash: queued for the admin's bank transfer). Called by
-- every cancel path after cancel_booking returns true. 'scheduled' when it
-- set the time, 'already' when the deposit was already due and not held,
-- 'skipped' for a booking that is not cancelled or has no online deposit
-- still held.
-- ---------------------------------------------------------------------------
create or replace function public.schedule_cancelled_deposit_release(p_booking_id uuid, p_actor uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
begin
  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'NOT_FOUND';
  end if;
  if v_booking.status <> 'cancelled' or not v_booking.deposit_online or v_booking.deposit_status <> 'collected' then
    return 'skipped';
  end if;
  if v_booking.deposit_release_at is not null and v_booking.deposit_release_at <= now() and not v_booking.deposit_hold then
    return 'already';
  end if;

  update public.bookings
    set deposit_release_at = now(), deposit_hold = false, updated_at = now()
    where id = p_booking_id;
  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (p_actor, case when p_actor is null then 'system' else 'admin' end, 'deposit.release_scheduled',
          p_booking_id, 'booking', p_booking_id::text,
          jsonb_build_object('by', 'cancellation', 'release_at', now(), 'was_held', v_booking.deposit_hold));
  return 'scheduled';
end;
$$;

revoke all on function public.schedule_cancelled_deposit_release(uuid, uuid) from public, anon, authenticated;
grant execute on function public.schedule_cancelled_deposit_release(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- Admin: withdraws a refund that is waiting for a bank transfer (a Billplz or
-- cash payment), for example one with the wrong amount, or a deposit release
-- queued before a problem was found. The reason is required. The refund is
-- kept, marked failed with 'cancelled: <reason>', so it no longer counts
-- against the caps or blocks a deduction or a settlement; the row stays.
-- A card refund is left to Stripe and refused here. 'cancelled', or
-- 'duplicate' when it was already cancelled.
-- ---------------------------------------------------------------------------
create or replace function public.cancel_manual_refund(p_refund_id uuid, p_reason text, p_actor uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_refund public.refunds;
  v_provider text;
  v_reason text := left(trim(coalesce(p_reason, '')), 500);
begin
  if v_reason = '' then
    raise exception 'REASON_REQUIRED';
  end if;
  select * into v_refund from public.refunds where id = p_refund_id;
  if not found then
    raise exception 'NOT_FOUND';
  end if;
  -- The booking first, as every other money function locks it.
  perform 1 from public.bookings where id = v_refund.booking_id for update;
  select * into v_refund from public.refunds where id = p_refund_id for update;
  if v_refund.status = 'failed' and coalesce(v_refund.failure_reason, '') like 'cancelled:%' then
    return 'duplicate';
  end if;
  if v_refund.status <> 'pending' then
    raise exception 'NOT_PENDING';
  end if;
  select provider into v_provider from public.payments where id = v_refund.payment_id;
  if v_provider = 'stripe' then
    raise exception 'NOT_MANUAL';
  end if;

  update public.refunds
    set status = 'failed', failure_reason = 'cancelled: ' || v_reason, updated_at = now()
    where id = p_refund_id;
  perform public.sync_refund_totals(v_refund.booking_id);

  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (p_actor, case when p_actor is null then 'system' else 'admin' end, 'refund.cancelled',
          v_refund.booking_id, 'refund', p_refund_id::text,
          jsonb_build_object('amount_sen', v_refund.amount_sen, 'purpose', v_refund.purpose, 'reason', v_reason));
  return 'cancelled';
end;
$$;

revoke all on function public.cancel_manual_refund(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.cancel_manual_refund(uuid, text, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- The scheduled task's catch-up on online deposits nobody is returning: the
-- release was never scheduled (the step after a confirmed return or a
-- cancellation failed), or the deposit refund failed later (a card refund
-- Stripe reported failed, or a bank-transfer refund the admin cancelled).
-- Takes up to p_limit bookings with the deposit paid online and still held,
-- returned or cancelled, not held back, with no release time and no deposit
-- refund pending or paid (so a deposit partly deducted whose rest is already
-- queued or returned is never taken again), and gives each a release time:
-- deposit_release_hours from now after a return, now after a cancellation.
-- Audited as the system. Returns how many it scheduled.
-- ---------------------------------------------------------------------------
create or replace function public.schedule_missed_deposit_releases(p_limit int)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hours int;
  v_id uuid;
  v_status text;
  v_at timestamptz;
  v_scheduled int := 0;
begin
  select deposit_release_hours into v_hours from public.app_settings where id = 1;
  for v_id, v_status in
    select b.id, b.status
    from public.bookings b
    where b.deposit_online
      and b.deposit_status = 'collected'
      and (b.rental_status = 'returned' or b.status = 'cancelled')
      and not b.deposit_hold
      and b.deposit_release_at is null
      and not exists (
        select 1 from public.refunds r
        where r.booking_id = b.id and r.purpose = 'deposit' and r.status in ('pending', 'succeeded')
      )
    order by b.updated_at
    limit greatest(coalesce(p_limit, 0), 0)
    for update of b skip locked
  loop
    v_at := case when v_status = 'cancelled' then now() else now() + make_interval(hours => coalesce(v_hours, 48)) end;
    update public.bookings set deposit_release_at = v_at, updated_at = now() where id = v_id;
    insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
    values (null, 'system', 'deposit.release_scheduled', v_id, 'booking', v_id::text,
            jsonb_build_object('by', 'catch_up', 'release_at', v_at));
    v_scheduled := v_scheduled + 1;
  end loop;
  return v_scheduled;
end;
$$;

revoke all on function public.schedule_missed_deposit_releases(int) from public, anon, authenticated;
grant execute on function public.schedule_missed_deposit_releases(int) to service_role;
