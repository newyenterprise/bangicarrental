-- Bangi Car Rental: what the admin's payouts page lists as payable, on the
-- database's clock.
--
-- /admin/payouts compared payable_at with the web server's clock, while
-- host_balance and record_host_payout use the database's now(). When the two
-- clocks differed, the page could show an amount that record_host_payout then
-- refused as AMOUNT_CHANGED (it never overpaid). The page now reads its entries
-- from this function, which applies exactly the rule of those two: not paid out
-- yet, and payable_at <= now(). Each entry carries its booking's reference.
-- For the server only.

create or replace function public.payable_host_entries()
returns table (
  id uuid,
  host_id uuid,
  booking_id uuid,
  booking_reference text,
  kind text,
  amount_sen int,
  note text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select l.id, l.host_id, l.booking_id, b.reference, l.kind, l.amount_sen, l.note, l.created_at
  from public.host_ledger l
  left join public.bookings b on b.id = l.booking_id
  where l.payout_id is null and l.payable_at <= now()
  order by l.created_at, l.id;
$$;

revoke all on function public.payable_host_entries() from public, anon, authenticated;
grant execute on function public.payable_host_entries() to service_role;
