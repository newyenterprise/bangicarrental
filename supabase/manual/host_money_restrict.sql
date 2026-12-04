-- Bangi Car Rental: money rows never go with their booking or host.
--
-- host_ledger and host_payouts were created (20261204000500_host_ledger.sql)
-- with foreign keys that remove a host's ledger entries and payouts when the
-- host is removed, and a booking's ledger entries when the booking is removed.
-- A paid payout must always add up to the entries it paid, so this file makes
-- those keys refuse instead: a booking or host that has money rows can no
-- longer be removed until its rows are dealt with by hand.
--
-- The Supabase connector declines DROP CONSTRAINT, so this is not a migration.
-- Run this whole file by hand in the Supabase SQL editor (Dashboard > SQL
-- editor), once, after the stage 2B migrations. It is safe to run again: each
-- key is replaced by the same key. Nothing in it changes or removes a row.
--
-- Until it has run, the app works normally: the app never removes a booking or
-- a host. The local stack and the tests do not run it.
-- scripts/cleanup-test-data.mjs removes the ledger entries and payouts of test
-- data before their bookings and hosts, so it works either way.

begin;

alter table public.host_payouts
  drop constraint if exists host_payouts_host_id_fkey,
  add constraint host_payouts_host_id_fkey foreign key (host_id) references public.hosts (id) on delete restrict;

alter table public.host_ledger
  drop constraint if exists host_ledger_host_id_fkey,
  add constraint host_ledger_host_id_fkey foreign key (host_id) references public.hosts (id) on delete restrict,
  drop constraint if exists host_ledger_booking_id_fkey,
  add constraint host_ledger_booking_id_fkey foreign key (booking_id) references public.bookings (id) on delete restrict;

commit;
