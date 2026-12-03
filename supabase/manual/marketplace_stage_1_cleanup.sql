-- Bangi Car Rental: the parts of the marketplace migrations that the Supabase
-- connector declined to run (it refuses SQL containing DROP FUNCTION, DROP
-- CONSTRAINT, DROP INDEX or DELETE without a confirmation it could not show).
--
-- Run this whole file once in the Supabase SQL editor (Dashboard > SQL editor).
-- It is safe to run again. Nothing in it removes data.
--
-- Until it has run, the app works normally. The only difference is what happens
-- when a booking row is deleted, which the app itself never does: the old rules
-- would delete the driver first made for that booking, or refuse the delete.
--
-- Source: supabase/migrations/20261203000100, 000500 and 000600.

begin;

-- 1. A booking no longer owns a driver, the driver's documents or its decisions:
--    deleting a booking leaves the account's driver and papers in place.
alter table public.drivers
  drop constraint if exists drivers_booking_id_fkey,
  add constraint drivers_booking_id_fkey foreign key (booking_id) references public.bookings (id) on delete set null;
alter table public.documents
  drop constraint if exists documents_booking_id_fkey,
  add constraint documents_booking_id_fkey foreign key (booking_id) references public.bookings (id) on delete set null;
alter table public.verification_decisions
  drop constraint if exists verification_decisions_booking_id_fkey,
  add constraint verification_decisions_booking_id_fkey foreign key (booking_id) references public.bookings (id) on delete set null;

-- 2. "One primary driver per booking" now lives on booking_drivers.
drop index if exists public.drivers_one_primary;

-- 3. Deleting a booking removes its driver links. A driver that belongs to an
--    account is never deleted with a booking. A driver with no account (a guest
--    booking) that has no other booking is removed with it, together with its
--    documents and decisions.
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

revoke all on function public.release_booking_drivers() from public, anon, authenticated;
grant execute on function public.release_booking_drivers() to service_role;

drop trigger if exists bookings_release_drivers on public.bookings;
create trigger bookings_release_drivers
  before delete on public.bookings
  for each row execute function public.release_booking_drivers();

-- 4. Functions the site no longer calls. create_booking_hold calls quote_rental,
--    so it goes first.
drop function if exists public.create_manual_booking(uuid, timestamptz, timestamptz, text, text, text, text, int, int, uuid);
drop function if exists public.create_booking_hold(uuid, timestamptz, timestamptz, text, text, text, text, text);
drop function if exists public.model_is_available(uuid, timestamptz, timestamptz);
drop function if exists public.quote_rental(uuid, timestamptz, timestamptz);

commit;

-- Optional, once the release has settled: remove the safety copy taken before
-- the migrations ran.
-- drop schema backup_pre_marketplace cascade;
