-- Bangi Car Rental: refund purposes.
-- One payment now carries the rental, the service fee and the deposit, so a
-- refund says which of them it returns and is capped at that part. A refund
-- of a payment made through Billplz or by hand is a bank transfer the admin
-- makes: it stays pending until the admin records the transfer's reference.
-- Renters keep the bank account those transfers go to.

-- ---------------------------------------------------------------------------
-- Refunds: what each returns, and how a bank transfer was completed
-- ---------------------------------------------------------------------------
alter table public.refunds
  add column purpose text not null default 'rental' check (purpose in ('rental', 'service_fee', 'deposit')),
  add column transfer_reference text,
  add column completed_by uuid references auth.users (id),
  add column completed_at timestamptz;

-- ---------------------------------------------------------------------------
-- A renter's bank account for refunds by bank transfer. Readable by its owner
-- and admins; the owner saves and changes it. The account number is never
-- written to the audit log, an email or a log line.
-- ---------------------------------------------------------------------------
create table public.renter_bank_details (
  user_id uuid primary key references auth.users (id) on delete cascade,
  bank_name text not null,
  account_name text not null,
  account_no text not null,
  updated_at timestamptz not null default now()
);

alter table public.renter_bank_details enable row level security;
revoke all on public.renter_bank_details from anon, authenticated;
grant select, insert, update on public.renter_bank_details to authenticated;
grant all on public.renter_bank_details to service_role;

create policy "own bank details" on public.renter_bank_details
  for select to authenticated
  using (user_id = auth.uid() or public.is_admin());

create policy "save own bank details" on public.renter_bank_details
  for insert to authenticated
  with check (user_id = auth.uid());

create policy "change own bank details" on public.renter_bank_details
  for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Admin: reserve a refund of one part of the payment. Counting refunds that
-- have not failed, the rental is capped at rental_total_sen, the service fee
-- at service_fee_sen and the deposit at deposit_sen less its deductions and
-- any deposit returned by hand (not by a refund); all
-- of them together never exceed what was received. The booking row lock plus
-- the unique idempotency key stop double clicks and concurrent requests
-- over-refunding. Same result as request_refund, which stays unused.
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
    v_cap := v_booking.rental_total_sen;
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
-- Records a succeeded deposit refund in the deposit ledger as returned (once
-- per refund), and settles the deposit when nothing of it is left. Called when
-- a bank transfer is completed and when Stripe reports a deposit refund done.
-- ---------------------------------------------------------------------------
create or replace function public.record_deposit_refund(p_refund_id uuid, p_actor uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_refund public.refunds;
  v_booking public.bookings;
  v_out int;
begin
  select * into v_refund from public.refunds where id = p_refund_id;
  if not found or v_refund.purpose <> 'deposit' or v_refund.status <> 'succeeded' then
    return 'skipped';
  end if;
  select * into v_booking from public.bookings where id = v_refund.booking_id for update;

  insert into public.deposit_transactions (booking_id, kind, amount_sen, method, reason, idempotency_key, recorded_by)
  values (v_refund.booking_id, 'returned', v_refund.amount_sen, 'refund', v_refund.reason,
          'deposit-refund:' || v_refund.id, p_actor)
  on conflict (idempotency_key) do nothing;
  if not found then
    return 'duplicate';
  end if;

  select coalesce(sum(amount_sen), 0) into v_out
    from public.deposit_transactions where booking_id = v_refund.booking_id and kind in ('deduction', 'returned');
  if v_out >= v_booking.deposit_sen then
    update public.bookings set deposit_status = 'settled', updated_at = now() where id = v_refund.booking_id;
  end if;

  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (p_actor, case when p_actor is null then 'system' else 'admin' end, 'deposit.returned',
          v_refund.booking_id, 'refund', v_refund.id::text,
          jsonb_build_object('amount_sen', v_refund.amount_sen, 'method', 'refund'));
  return 'recorded';
end;
$$;

-- ---------------------------------------------------------------------------
-- Admin: the bank transfer for a pending refund was made. Needs the transfer's
-- reference. A card refund is left to Stripe and refused here.
-- ---------------------------------------------------------------------------
create or replace function public.complete_manual_refund(p_refund_id uuid, p_reference text, p_actor uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_refund public.refunds;
  v_provider text;
begin
  if coalesce(trim(p_reference), '') = '' then
    raise exception 'REFERENCE_REQUIRED';
  end if;
  select * into v_refund from public.refunds where id = p_refund_id;
  if not found then
    raise exception 'NOT_FOUND';
  end if;
  -- The booking first, as every other money function locks it.
  perform 1 from public.bookings where id = v_refund.booking_id for update;
  select * into v_refund from public.refunds where id = p_refund_id for update;
  if v_refund.status = 'succeeded' then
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
    set status = 'succeeded', transfer_reference = left(trim(p_reference), 200),
        completed_by = p_actor, completed_at = now(), updated_at = now()
    where id = p_refund_id;
  if v_refund.purpose = 'deposit' then
    perform public.record_deposit_refund(p_refund_id, p_actor);
  end if;
  perform public.sync_refund_totals(v_refund.booking_id);

  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (p_actor, 'admin', 'refund.completed', v_refund.booking_id, 'refund', p_refund_id::text,
          jsonb_build_object('amount_sen', v_refund.amount_sen, 'purpose', v_refund.purpose));
  return 'completed';
end;
$$;

-- ---------------------------------------------------------------------------
-- Recomputes the refunded total and the payment status. Replaced in place
-- (same signature, so its service_role-only grant carries over). refunded_sen
-- counts the rental and the service fee only: a returned deposit is the
-- renter's own money coming back and never changes the payment status. The
-- payment is refunded when the rental and the service fee are both back, or
-- when everything received has gone back (a payment short of the total).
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
          when v_refunded >= rental_total_sen + service_fee_sen then 'refunded'
          when v_received > 0 and v_refunded_all >= v_received then 'refunded'
          when payment_status = 'needs_attention' then 'needs_attention'
          else 'partially_refunded'
        end,
        updated_at = now()
    where id = p_booking_id;
end;
$$;

-- New functions: only the service role (server-side code) may execute them.
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.request_booking_refund(uuid, text, int, text, text, uuid)',
    'public.record_deposit_refund(uuid, uuid)',
    'public.complete_manual_refund(uuid, text, uuid)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end;
$$;
