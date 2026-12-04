-- Bangi Car Rental: a host decides a renter's request to move a booking to other dates.
-- Row level security lets only the renter and admins read booking_requests, so a host
-- reads the date-change requests on their own bookings through this view, as they read
-- bookings and drivers: the dates asked for, the renter's message and where it stands,
-- never who asked or anything else about the renter.
create view public.host_date_change_requests with (security_barrier = true) as
select
  r.id,
  r.booking_id,
  r.requested_starts_at,
  r.requested_ends_at,
  r.message,
  r.status,
  r.created_at
from public.booking_requests r
join public.bookings b on b.id = r.booking_id
where r.kind = 'date_change'
  and b.host_id = public.current_host_id();

revoke all on public.host_date_change_requests from anon, authenticated;
grant select on public.host_date_change_requests to authenticated;
grant all on public.host_date_change_requests to service_role;
