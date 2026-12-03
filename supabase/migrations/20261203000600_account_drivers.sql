-- Bangi Car Rental: drivers are checked once per account.
-- A driver (name, ID number, licence) and their documents used to belong to one
-- booking and were checked again for every booking. They now belong to the
-- renter's account and are linked to bookings through booking_drivers. Hosts see
-- a driver only through the host_booking_drivers view (name, verified mark, last
-- four licence characters). The old booking_id columns stay, nullable and no
-- longer written for new documents and decisions, because today's pages still
-- read them until the booking pages are replaced.

alter table public.drivers
  add column owner_id uuid references auth.users (id) on delete cascade,
  add column is_self boolean not null default false,
  add constraint drivers_self_has_owner check (not is_self or owner_id is not null);
alter table public.drivers alter column booking_id drop not null;
alter table public.documents alter column booking_id drop not null;
alter table public.verification_decisions alter column booking_id drop not null;

-- A booking no longer owns the driver, the driver's documents or its decisions:
-- deleting a booking leaves the account's driver and papers in place. These
-- columns only remember which booking they were first made for.
alter table public.drivers
  drop constraint drivers_booking_id_fkey,
  add constraint drivers_booking_id_fkey foreign key (booking_id) references public.bookings (id) on delete set null;
alter table public.documents
  drop constraint documents_booking_id_fkey,
  add constraint documents_booking_id_fkey foreign key (booking_id) references public.bookings (id) on delete set null;
alter table public.verification_decisions
  drop constraint verification_decisions_booking_id_fkey,
  add constraint verification_decisions_booking_id_fkey foreign key (booking_id) references public.bookings (id) on delete set null;

create index drivers_owner_idx on public.drivers (owner_id);
create unique index drivers_one_self on public.drivers (owner_id) where is_self;

-- "One primary driver per booking" now lives on booking_drivers; one account
-- driver can be primary on many bookings.
drop index public.drivers_one_primary;

create table public.booking_drivers (
  booking_id uuid not null references public.bookings (id) on delete cascade,
  driver_id uuid not null references public.drivers (id) on delete restrict,
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (booking_id, driver_id)
);
create index booking_drivers_driver_idx on public.booking_drivers (driver_id);
create unique index booking_drivers_one_primary on public.booking_drivers (booking_id) where is_primary;

-- ---------------------------------------------------------------------------
-- Backfill. A driver belongs to the account that rented the booking; a booking
-- not yet claimed by an account leaves its driver without an owner, readable by
-- admins only. Each owner's own driver is their most recent approved primary
-- driver, or their most recent primary driver when none is approved, so a
-- renter whose newest booking was never verified keeps the approved driver.
-- ---------------------------------------------------------------------------
update public.drivers d
  set owner_id = b.renter_id
  from public.bookings b
  where b.id = d.booking_id and b.renter_id is not null;

insert into public.booking_drivers (booking_id, driver_id, is_primary, created_at)
select d.booking_id, d.id, d.is_primary, d.created_at
from public.drivers d
where d.booking_id is not null;

update public.drivers
  set is_self = true
  where id in (
    select distinct on (owner_id) id
    from public.drivers
    where owner_id is not null and is_primary
    order by owner_id, (status = 'approved') desc, created_at desc, id desc
  );

-- ---------------------------------------------------------------------------
-- Access rules: a driver, their documents and their decisions are readable by
-- the account that owns the driver, and by admins. Hosts get no policy on any
-- of them; they see drivers through host_booking_drivers below.
-- ---------------------------------------------------------------------------
drop policy "own drivers" on public.drivers;
drop policy "own documents" on public.documents;
drop policy "own verification decisions" on public.verification_decisions;

create policy "own drivers" on public.drivers
  for select to authenticated
  using (owner_id = auth.uid() or public.is_admin());

create policy "own documents" on public.documents
  for select to authenticated
  using (
    public.is_admin()
    or exists (select 1 from public.drivers d where d.id = documents.driver_id and d.owner_id = auth.uid())
  );

create policy "own verification decisions" on public.verification_decisions
  for select to authenticated
  using (
    public.is_admin()
    or exists (select 1 from public.drivers d where d.id = verification_decisions.driver_id and d.owner_id = auth.uid())
  );

alter table public.booking_drivers enable row level security;
revoke all on public.booking_drivers from anon, authenticated;
grant select on public.booking_drivers to authenticated;
grant all on public.booking_drivers to service_role;

create policy "own booking drivers" on public.booking_drivers
  for select to authenticated
  using (public.owns_booking(booking_id) or public.is_admin());

-- ---------------------------------------------------------------------------
-- What a host may see of a driver on their own bookings: the name, whether the
-- driver is verified and the last four licence characters. Never the ID number,
-- licence number, date of birth, phone or address.
-- ---------------------------------------------------------------------------
create view public.host_booking_drivers with (security_barrier = true) as
select
  bd.booking_id,
  d.full_name,
  bd.is_primary,
  (d.status = 'approved') as verified,
  right(d.licence_number, 4) as licence_last4
from public.booking_drivers bd
join public.drivers d on d.id = bd.driver_id
join public.bookings b on b.id = bd.booking_id
where b.host_id = public.current_host_id();

revoke all on public.host_booking_drivers from anon, authenticated;
grant select on public.host_booking_drivers to authenticated;
grant all on public.host_booking_drivers to service_role;

-- ---------------------------------------------------------------------------
-- Functions
-- ---------------------------------------------------------------------------

-- True when the booking has at least one linked driver, every linked driver is
-- approved, and each licence is still valid on the day the car is returned
-- (Kuala Lumpur date).
create or replace function public.booking_drivers_ready(p_booking_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (select 1 from public.booking_drivers bd where bd.booking_id = p_booking_id)
    and not exists (
      select 1
      from public.booking_drivers bd
      join public.drivers d on d.id = bd.driver_id
      join public.bookings b on b.id = bd.booking_id
      where bd.booking_id = p_booking_id
        and (
          d.status <> 'approved'
          or d.licence_expiry is null
          or d.licence_expiry < (b.ends_at at time zone 'Asia/Kuala_Lumpur')::date
        )
    );
$$;

-- Links the renter's own driver to the booking as its primary driver. When the
-- account has none yet, a draft one is created from the booking's name and
-- phone. A booking with no account yet gets an unowned driver. A driver created
-- here also gets booking_id set, so the booking pages that still read drivers by
-- booking keep working. Safe to call again: a booking keeps its first primary.
create or replace function public.link_self_driver(p_booking_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_driver uuid;
begin
  select * into v_booking from public.bookings where id = p_booking_id;
  if not found then
    raise exception 'BOOKING_NOT_FOUND';
  end if;

  select driver_id into v_driver
  from public.booking_drivers
  where booking_id = p_booking_id and is_primary;
  if found then
    return v_driver;
  end if;

  if v_booking.renter_id is not null then
    -- two payments by the same renter must not both create their driver
    perform pg_advisory_xact_lock(hashtextextended('self_driver:' || v_booking.renter_id::text, 0));
    select id into v_driver from public.drivers where owner_id = v_booking.renter_id and is_self;
  end if;

  if v_driver is null then
    insert into public.drivers (booking_id, owner_id, is_self, is_primary, full_name, phone)
    values (
      p_booking_id, v_booking.renter_id, v_booking.renter_id is not null, true,
      v_booking.customer_name, v_booking.customer_phone
    )
    returning id into v_driver;
  end if;

  insert into public.booking_drivers (booking_id, driver_id, is_primary)
  values (p_booking_id, v_driver, true)
  on conflict (booking_id, driver_id) do update set is_primary = true;
  return v_driver;
end;
$$;

-- Deleting a booking removes its driver links. A driver that belongs to an
-- account is never deleted with a booking. A driver with no account (a guest
-- booking) that has no other booking is removed with it, together with its
-- documents and decisions, so no one's identity papers are left without an owner.
create or replace function public.release_booking_drivers()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_linked uuid[];
begin
  select coalesce(array_agg(driver_id), '{}') into v_linked
  from public.booking_drivers where booking_id = old.id;
  delete from public.booking_drivers where booking_id = old.id;
  delete from public.drivers d
  where d.owner_id is null
    and (d.id = any (v_linked) or d.booking_id = old.id)
    and not exists (select 1 from public.booking_drivers bd where bd.driver_id = d.id);
  return old;
end;
$$;

create trigger bookings_release_drivers
  before delete on public.bookings
  for each row execute function public.release_booking_drivers();

-- Only the service role (server-side code) may execute the new functions.
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.booking_drivers_ready(uuid)',
    'public.link_self_driver(uuid)',
    'public.release_booking_drivers()'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end;
$$;

-- Records a verified successful payment. Same as before, with two changes: the
-- booking's driver is linked from the renter's account instead of being created
-- per booking, and the host is not emailed when the host is the business itself
-- (the admin already gets admin_booking_paid).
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
  elsif p_amount_sen <> v_booking.rental_total_sen then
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

  insert into public.audit_log (actor_role, action, booking_id, entity_type, entity_id, metadata)
  values ('system', 'payment.succeeded', p_booking_id, 'booking', p_booking_id::text,
          jsonb_build_object('amount_sen', p_amount_sen, 'livemode', p_livemode));
  return 'paid';
end;
$$;
