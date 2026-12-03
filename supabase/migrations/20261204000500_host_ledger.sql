-- Bangi Car Rental: what each host has earned, and payouts.
-- Every amount owed to a community host, or taken off what is owed, is one
-- row of host_ledger: the earning of a returned booking (the rental less the
-- commission), a deposit deduction the admin passes on to the host, a penalty,
-- or an adjustment. A positive amount is owed to the host; a negative one
-- reduces what is owed. A payout is a bank transfer the admin makes by hand
-- and records here: it takes every unpaid entry that is payable, and stamps
-- them with it. The business host is paid directly and has no ledger.
-- Rows are never deleted by a function; a paid entry keeps its payout.

-- ---------------------------------------------------------------------------
-- Payouts: one bank transfer to a host
-- ---------------------------------------------------------------------------
create table public.host_payouts (
  id uuid primary key default gen_random_uuid(),
  host_id uuid not null references public.hosts (id) on delete cascade,
  amount_sen int not null check (amount_sen > 0),
  reference text not null check (trim(reference) <> ''),
  note text,
  paid_by uuid references auth.users (id),
  paid_at timestamptz not null default now()
);

create index host_payouts_host_idx on public.host_payouts (host_id, paid_at desc);

-- ---------------------------------------------------------------------------
-- The ledger. The sign of an amount follows its kind; the idempotency key
-- makes every entry once only ('earning:<booking id>', 'award:<deposit
-- transaction id>', or the key of the admin's form).
-- ---------------------------------------------------------------------------
create table public.host_ledger (
  id uuid primary key default gen_random_uuid(),
  host_id uuid not null references public.hosts (id) on delete cascade,
  booking_id uuid references public.bookings (id) on delete cascade,
  kind text not null check (kind in ('earning', 'deposit_award', 'penalty', 'adjustment')),
  amount_sen int not null,
  payable_at timestamptz not null default now(),
  payout_id uuid references public.host_payouts (id),
  note text not null default '',
  idempotency_key text not null unique,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  constraint host_ledger_amount_sign check (
    case kind
      when 'earning' then amount_sen > 0
      when 'deposit_award' then amount_sen > 0
      when 'penalty' then amount_sen < 0
      else amount_sen <> 0
    end
  )
);

create index host_ledger_unpaid_idx on public.host_ledger (host_id, payable_at) where payout_id is null;
create index host_ledger_payout_idx on public.host_ledger (payout_id) where payout_id is not null;
create index host_ledger_booking_idx on public.host_ledger (booking_id) where booking_id is not null;

-- ---------------------------------------------------------------------------
-- Row level security: a host reads their own rows, an admin reads all.
-- Writes go through the functions below, with the service role only. A
-- signed-in user may read only the columns a host is shown: the admin's
-- payout note, who paid, who made an entry and its key stay with the admin
-- pages, which read through the service role.
-- ---------------------------------------------------------------------------
alter table public.host_payouts enable row level security;
alter table public.host_ledger enable row level security;

revoke all on public.host_payouts, public.host_ledger from anon, authenticated;
grant select (id, host_id, amount_sen, reference, paid_at) on public.host_payouts to authenticated;
grant select (id, host_id, booking_id, kind, amount_sen, payable_at, payout_id, note, created_at) on public.host_ledger to authenticated;
grant all on public.host_payouts, public.host_ledger to service_role;

create policy "own payouts" on public.host_payouts
  for select to authenticated
  using (host_id = public.my_host_id() or public.is_admin());

create policy "own ledger" on public.host_ledger
  for select to authenticated
  using (host_id = public.my_host_id() or public.is_admin());

-- ---------------------------------------------------------------------------
-- The earning of one returned booking: its host_earnings_sen (the rental less
-- the commission, as quoted), payable at once. Once per booking. Nothing for
-- the business host or a booking that earned nothing ('skipped').
-- ---------------------------------------------------------------------------
create or replace function public.record_host_earning(p_booking_id uuid)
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
  if v_booking.rental_status <> 'returned' then
    raise exception 'NOT_RETURNED';
  end if;
  select is_business into v_business from public.hosts where id = v_booking.host_id;
  if v_business or v_booking.host_earnings_sen <= 0 then
    return 'skipped';
  end if;

  insert into public.host_ledger (host_id, booking_id, kind, amount_sen, payable_at, idempotency_key)
  values (v_booking.host_id, p_booking_id, 'earning', v_booking.host_earnings_sen, now(), 'earning:' || p_booking_id::text)
  on conflict (idempotency_key) do nothing
  returning id into v_entry_id;
  if v_entry_id is null then
    return 'duplicate';
  end if;

  insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
  values (null, 'system', 'host_earning.recorded', p_booking_id, 'host_ledger', v_entry_id::text,
          jsonb_build_object('host_id', v_booking.host_id, 'amount_sen', v_booking.host_earnings_sen));
  return 'recorded';
end;
$$;

-- ---------------------------------------------------------------------------
-- The scheduled task's catch-up: records the earning of up to p_limit
-- returned bookings of community hosts that have none yet (a confirmed return
-- whose earning failed to record). Returns how many it recorded.
-- ---------------------------------------------------------------------------
create or replace function public.record_missed_host_earnings(p_limit int)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_recorded int := 0;
begin
  for v_id in
    select b.id
    from public.bookings b
    join public.hosts h on h.id = b.host_id
    where b.rental_status = 'returned'
      and not h.is_business
      and b.host_earnings_sen > 0
      and not exists (select 1 from public.host_ledger l where l.idempotency_key = 'earning:' || b.id::text)
    order by b.updated_at
    limit greatest(coalesce(p_limit, 0), 0)
  loop
    if public.record_host_earning(v_id) = 'recorded' then
      v_recorded := v_recorded + 1;
    end if;
  end loop;
  return v_recorded;
end;
$$;

-- ---------------------------------------------------------------------------
-- An entry the admin makes: a deposit deduction passed on to the host
-- (positive), a penalty (negative) or an adjustment (either, not zero). The
-- note is required. A booking, when given, must be one of the host's.
-- ---------------------------------------------------------------------------
create or replace function public.record_host_ledger_entry(
  p_host_id uuid,
  p_booking_id uuid,
  p_kind text,
  p_amount_sen int,
  p_note text,
  p_idempotency_key text,
  p_actor uuid
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_host public.hosts;
  v_entry_id uuid;
begin
  if p_kind is null or p_kind not in ('deposit_award', 'penalty', 'adjustment') then
    raise exception 'INVALID_KIND';
  end if;
  if coalesce(trim(p_note), '') = '' then
    raise exception 'NOTE_REQUIRED';
  end if;
  if p_amount_sen is null
     or (p_kind = 'deposit_award' and p_amount_sen <= 0)
     or (p_kind = 'penalty' and p_amount_sen >= 0)
     or (p_kind = 'adjustment' and p_amount_sen = 0) then
    raise exception 'INVALID_AMOUNT';
  end if;
  if coalesce(trim(p_idempotency_key), '') = '' then
    raise exception 'INVALID_KEY';
  end if;
  select * into v_host from public.hosts where id = p_host_id;
  if not found then
    raise exception 'NOT_FOUND';
  end if;
  if v_host.is_business then
    raise exception 'BUSINESS_HOST';
  end if;
  if p_booking_id is not null
     and not exists (select 1 from public.bookings where id = p_booking_id and host_id = p_host_id) then
    raise exception 'NOT_FOUND';
  end if;

  insert into public.host_ledger (host_id, booking_id, kind, amount_sen, note, idempotency_key, created_by)
  values (p_host_id, p_booking_id, p_kind, p_amount_sen, left(trim(p_note), 1000), p_idempotency_key, p_actor)
  on conflict (idempotency_key) do nothing
  returning id into v_entry_id;
  return case when v_entry_id is null then 'duplicate' else 'recorded' end;
end;
$$;

-- ---------------------------------------------------------------------------
-- What a host is owed now: the entries not yet paid out that are payable.
-- ---------------------------------------------------------------------------
create or replace function public.host_balance(p_host_id uuid)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(amount_sen), 0)::int
  from public.host_ledger
  where host_id = p_host_id and payout_id is null and payable_at <= now();
$$;

-- ---------------------------------------------------------------------------
-- Admin: the bank transfer to a host was made. Takes every unpaid, payable
-- entry of the host (locked, so two payouts never take the same entry),
-- refuses when they come to nothing or less, and records one payout for
-- their sum. A second submit of the same payout finds nothing to pay. With
-- p_expected_sen (the amount the admin saw and transferred), a sum that has
-- changed since is refused (AMOUNT_CHANGED) and nothing is recorded.
-- ---------------------------------------------------------------------------
create or replace function public.record_host_payout(
  p_host_id uuid,
  p_reference text,
  p_note text,
  p_actor uuid,
  p_expected_sen int default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
  v_sum int;
  v_payout_id uuid;
begin
  if coalesce(trim(p_reference), '') = '' then
    raise exception 'REFERENCE_REQUIRED';
  end if;
  -- The host first: two payouts to one host wait for each other.
  perform 1 from public.hosts where id = p_host_id for update;
  if not found then
    raise exception 'NOT_FOUND';
  end if;

  select array_agg(id), coalesce(sum(amount_sen), 0)::int
    into v_ids, v_sum
    from (
      select id, amount_sen
      from public.host_ledger
      where host_id = p_host_id and payout_id is null and payable_at <= now()
      for update
    ) entries;
  if v_sum <= 0 then
    raise exception 'NOTHING_TO_PAY';
  end if;
  if p_expected_sen is not null and v_sum <> p_expected_sen then
    raise exception 'AMOUNT_CHANGED';
  end if;

  insert into public.host_payouts (host_id, amount_sen, reference, note, paid_by)
  values (p_host_id, v_sum, left(trim(p_reference), 200), nullif(left(trim(coalesce(p_note, '')), 1000), ''), p_actor)
  returning id into v_payout_id;
  update public.host_ledger set payout_id = v_payout_id where id = any(v_ids);

  return jsonb_build_object('payout_id', v_payout_id, 'amount_sen', v_sum, 'entries', coalesce(array_length(v_ids, 1), 0));
end;
$$;

revoke all on function public.record_host_earning(uuid) from public, anon, authenticated;
revoke all on function public.record_missed_host_earnings(int) from public, anon, authenticated;
revoke all on function public.record_host_ledger_entry(uuid, uuid, text, int, text, text, uuid) from public, anon, authenticated;
revoke all on function public.host_balance(uuid) from public, anon, authenticated;
revoke all on function public.record_host_payout(uuid, text, text, uuid, int) from public, anon, authenticated;
grant execute on function public.record_host_earning(uuid) to service_role;
grant execute on function public.record_missed_host_earnings(int) to service_role;
grant execute on function public.record_host_ledger_entry(uuid, uuid, text, int, text, text, uuid) to service_role;
grant execute on function public.host_balance(uuid) to service_role;
grant execute on function public.record_host_payout(uuid, text, text, uuid, int) to service_role;

-- ---------------------------------------------------------------------------
-- host_bookings gains two columns at the end: the platform's commission and
-- what the host earns from the booking. Everything before them is as it was.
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
  b.host_earnings_sen
from public.bookings b
where b.host_id = public.current_host_id();
