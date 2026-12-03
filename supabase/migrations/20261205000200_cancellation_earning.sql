-- Bangi Car Rental: what a cancellation costs, recorded on the booking, and
-- the host's earning from it.
-- A cancellation happens in two steps. First the booking is cancelled and
-- the dates are freed, and what the cancellation costs each side (worked out
-- by the server under the booking's rule) is stored with it. Then the server
-- settles it: the refunds, the host's earning and any penalty, each once
-- only, and finally the time it was settled. A settlement that stops half
-- way is finished by the scheduled task. Both functions are new and
-- executable by the service role only; this file keeps every row it finds.

-- ---------------------------------------------------------------------------
-- Cancels a booking (the existing cancel_booking: frees the dates, supersedes
-- an agreement waiting for signature, audits) and stores who cancelled and
-- the outcome, unsettled. p_by is the server's own name for who cancelled;
-- the booking keeps the broader one (an admin either way, the system for a
-- deadline or papers that expired). False when the booking cannot be
-- cancelled (already cancelled, expired or picked up), as cancel_booking.
--
-- The outcome was worked out from a read of the booking. If a payment landed
-- in between (the outcome's rental is not what the booking has now been paid
-- for), it is refused with OUTCOME_STALE and nothing changes, so a paid
-- booking is never cancelled with nothing to give back.
-- ---------------------------------------------------------------------------
create or replace function public.mark_booking_cancelled(
  p_booking_id uuid,
  p_by text,
  p_outcome jsonb,
  p_reason text,
  p_actor uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_paid boolean;
  v_rental int;
begin
  if p_by is null or p_by not in ('renter', 'host', 'admin_policy', 'admin_full', 'no_show', 'deadline', 'expired_papers') then
    raise exception 'INVALID_BY';
  end if;
  if p_outcome is null or jsonb_typeof(p_outcome) <> 'object'
     or coalesce(jsonb_typeof(p_outcome -> 'rentalRefundSen'), '') <> 'number'
     or coalesce(jsonb_typeof(p_outcome -> 'keptRentalSen'), '') <> 'number' then
    raise exception 'INVALID_OUTCOME';
  end if;

  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found or v_booking.status in ('cancelled', 'expired') or v_booking.rental_status <> 'not_started' then
    return false;
  end if;

  v_paid := exists (select 1 from public.payments where booking_id = p_booking_id and status = 'succeeded');
  v_rental := (p_outcome ->> 'rentalRefundSen')::int + (p_outcome ->> 'keptRentalSen')::int;
  if v_rental <> (case when v_paid then v_booking.rental_total_sen else 0 end) then
    raise exception 'OUTCOME_STALE';
  end if;

  if not public.cancel_booking(p_booking_id, p_reason, p_actor) then
    return false;
  end if;

  update public.bookings
    set cancelled_by = case p_by
          when 'admin_policy' then 'admin'
          when 'admin_full' then 'admin'
          when 'deadline' then 'system'
          when 'expired_papers' then 'system'
          else p_by
        end,
        cancellation_outcome = p_outcome,
        cancellation_settled_at = null,
        updated_at = now()
    where id = p_booking_id;
  return true;
end;
$$;

-- ---------------------------------------------------------------------------
-- The host's earning from a cancelled booking: the part of the rental that
-- was kept, less commission, payable at once. It shares its key with the
-- earning of a returned booking ('earning:' || booking id), so a booking
-- earns once, by one route or the other. Nothing for the business host or
-- an amount of 0 ('skipped'). The amount is never more than the rental.
-- ---------------------------------------------------------------------------
create or replace function public.record_cancellation_earning(p_booking_id uuid, p_amount_sen int)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_business boolean;
  v_entry_id uuid;
begin
  select * into v_booking from public.bookings where id = p_booking_id;
  if not found then
    raise exception 'NOT_FOUND';
  end if;
  if v_booking.status <> 'cancelled' then
    raise exception 'NOT_CANCELLED';
  end if;
  if p_amount_sen is null or p_amount_sen < 0 or p_amount_sen > v_booking.rental_total_sen then
    raise exception 'INVALID_AMOUNT';
  end if;
  select is_business into v_business from public.hosts where id = v_booking.host_id;
  if v_business or p_amount_sen = 0 then
    return 'skipped';
  end if;

  insert into public.host_ledger (host_id, booking_id, kind, amount_sen, payable_at, note, idempotency_key)
  values (v_booking.host_id, p_booking_id, 'earning', p_amount_sen, now(),
          'Tempahan dibatalkan / Booking cancelled', 'earning:' || p_booking_id::text)
  on conflict (idempotency_key) do nothing
  returning id into v_entry_id;
  if v_entry_id is null then
    return 'duplicate';
  end if;

  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (null, 'system', 'host_earning.recorded', p_booking_id, 'host_ledger', v_entry_id::text,
          jsonb_build_object('host_id', v_booking.host_id, 'amount_sen', p_amount_sen, 'by', 'cancellation'));
  return 'recorded';
end;
$$;

revoke all on function public.mark_booking_cancelled(uuid, text, jsonb, text, uuid) from public, anon, authenticated;
revoke all on function public.record_cancellation_earning(uuid, int) from public, anon, authenticated;
grant execute on function public.mark_booking_cancelled(uuid, text, jsonb, text, uuid) to service_role;
grant execute on function public.record_cancellation_earning(uuid, int) to service_role;
