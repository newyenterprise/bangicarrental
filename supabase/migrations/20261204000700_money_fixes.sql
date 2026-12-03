-- Bangi Car Rental: money fixes found in the final review of the money release.
-- Every function here is either new (executable by the service role only) or
-- replaced in place with the same arguments, so its grants carry over. Nothing
-- is removed and no row is ever deleted.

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
