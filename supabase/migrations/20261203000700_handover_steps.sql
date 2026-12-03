-- Bangi Car Rental: handover in two steps, by the host or an admin.
-- A pickup or return is first recorded (readings, notes, photos) and then
-- confirmed. Only the confirmation changes the booking's rental status, and it
-- needs at least four photos. A return can be marked as having a problem. A
-- host who cannot hand the car over records that on the booking; the admin
-- decides what happens next (nothing is cancelled or refunded by it).

alter table public.handovers
  add column completed_at timestamptz,
  add column problem boolean not null default false,
  add column problem_note text not null default '';

-- Handovers recorded before this change already changed the rental status, so
-- they count as confirmed.
update public.handovers set completed_at = recorded_at where completed_at is null;

alter table public.bookings
  add column handover_refused_at timestamptz,
  add column handover_refused_note text;

-- ---------------------------------------------------------------------------
-- host_bookings gains three columns at the end: whether the booking is ready
-- for pickup, and the host's "cannot hand over" record. Ready means confirmed,
-- paid, every linked driver approved with a licence valid on the return date
-- (Kuala Lumpur), and the current agreement signed: the same rule as
-- computeBookingState().readyForPickup and booking_drivers_ready(). The driver
-- rule is written out here because a view calls functions with the rights of
-- the user reading it, and booking_drivers_ready() is for the service role only.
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
  b.handover_refused_note
from public.bookings b
where b.host_id = public.current_host_id();
