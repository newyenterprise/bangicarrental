-- Foreign drivers and the international driving permit.
--
-- Every driver records a nationality and the country that issued their licence (ISO 3166-1 alpha-2). A licence from
-- outside ASEAN needs an international driving permit, which the reviewing admin can waive with a reason. The permit
-- is stored as a licence document with variant 'permit', so the existing check on documents.kind stays as it is.
-- Existing MyKad drivers are taken to be Malaysian with a Malaysian licence; passport drivers are left empty and are
-- asked on their next edit.

alter table public.drivers
  add column nationality text check (nationality ~ '^[A-Z]{2}$'),
  add column licence_country text check (licence_country ~ '^[A-Z]{2}$'),
  add column permit_waived_at timestamptz,
  add column permit_waived_by uuid references auth.users (id) on delete set null,
  add column permit_waived_reason text;

alter table public.documents
  add column variant text not null default 'main' check (variant in ('main', 'permit'));
alter table public.documents
  add constraint documents_permit_is_licence check (variant = 'main' or kind = 'licence');

update public.drivers
set nationality = 'MY', licence_country = 'MY'
where id_type = 'mykad' and nationality is null and licence_country is null;

-- What a host may see of a driver on their own bookings gains the licence country (at the end), so the host knows a
-- foreign licence is coming. Still never the ID number, licence number, date of birth, phone or address.
create or replace view public.host_booking_drivers with (security_barrier = true) as
select
  bd.booking_id,
  d.full_name,
  bd.is_primary,
  (d.status = 'approved') as verified,
  right(d.licence_number, 4) as licence_last4,
  d.licence_country
from public.booking_drivers bd
join public.drivers d on d.id = bd.driver_id
join public.bookings b on b.id = bd.booking_id
where b.host_id = public.current_host_id();

revoke all on public.host_booking_drivers from anon, authenticated;
grant select on public.host_booking_drivers to authenticated;
grant all on public.host_booking_drivers to service_role;
