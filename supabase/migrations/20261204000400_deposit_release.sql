-- Bangi Car Rental: returning the deposit.
-- A deposit paid online is returned by itself once the car is back: when the
-- return is confirmed without a problem, the booking gets a release time
-- (app_settings.deposit_release_hours later) and the scheduled task refunds
-- what is left of the deposit then. A return with a problem holds the deposit
-- instead, until the admin releases it (less any deduction). A booking whose
-- deposit was taken at pickup is not touched.

-- ---------------------------------------------------------------------------
-- Bookings: when the deposit is due back, and whether it is held back. The
-- reason for a hold is not stored here: a renter reads every column of their
-- own booking, so the reason goes only into the hold's audit log entry, which
-- only admins read.
-- ---------------------------------------------------------------------------
alter table public.bookings
  add column deposit_release_at timestamptz,
  add column deposit_hold boolean not null default false;

-- The scheduled task looks for deposits that are due.
create index bookings_deposit_release_idx on public.bookings (deposit_release_at) where deposit_release_at is not null;

-- ---------------------------------------------------------------------------
-- Settles an online deposit that has nothing left to return: deductions,
-- deposit returned by hand and succeeded deposit refunds have used all of it.
-- Says why it did not when a deposit refund is still pending ('pending') or
-- something is left ('left'); a deposit not paid online or not held is left
-- alone ('skipped'). The same rule as request_booking_refund's deposit cap.
-- ---------------------------------------------------------------------------
create or replace function public.settle_used_deposit(p_booking_id uuid, p_actor uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_used int;
  v_refunded int;
begin
  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'NOT_FOUND';
  end if;
  if not v_booking.deposit_online or v_booking.deposit_status <> 'collected' then
    return 'skipped';
  end if;
  if exists (select 1 from public.refunds where booking_id = p_booking_id and purpose = 'deposit' and status = 'pending') then
    return 'pending';
  end if;

  -- Deductions, and deposit returned by hand: a 'returned' row a refund made is counted as that refund.
  select coalesce(sum(amount_sen), 0) into v_used
    from public.deposit_transactions
    where booking_id = p_booking_id
      and (kind = 'deduction'
           or (kind = 'returned' and coalesce(idempotency_key, '') not like 'deposit-refund:%'));
  select coalesce(sum(amount_sen), 0) into v_refunded
    from public.refunds where booking_id = p_booking_id and purpose = 'deposit' and status = 'succeeded';
  if v_booking.deposit_sen - v_used - v_refunded > 0 then
    return 'left';
  end if;

  update public.bookings
    set deposit_status = 'settled', deposit_release_at = null, updated_at = now()
    where id = p_booking_id;
  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (p_actor, case when p_actor is null then 'system' else 'admin' end, 'deposit.settled',
          p_booking_id, 'booking', p_booking_id::text,
          jsonb_build_object('deposit_sen', v_booking.deposit_sen, 'used_sen', v_used, 'refunded_sen', v_refunded));
  return 'settled';
end;
$$;

revoke all on function public.settle_used_deposit(uuid, uuid) from public, anon, authenticated;
grant execute on function public.settle_used_deposit(uuid, uuid) to service_role;
