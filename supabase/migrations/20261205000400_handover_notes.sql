-- Bangi Car Rental: notes a host or admin writes about a handover, kept where
-- the renter cannot read them.
--
-- Row level security lets a renter read every column of their own booking and
-- of its handovers, so the reason a car could not be handed over
-- (bookings.handover_refused_note) and the problem found at the return
-- (handovers.problem_note) were readable by the renter through the API. They
-- now live in handover_notes, which admins and the host who owns the booking
-- read, and nobody else. The server writes it, after its own permission check.
-- A return's problem note can be corrected: each correction is a new row and
-- the latest one counts.
--
-- The two old columns stay but are no longer written; what they hold is copied
-- over first and then blanked. A note keeps its booking: a booking with notes
-- can only be removed after its notes. A note outlives the account that wrote
-- it: removing that account leaves the note in place with no author, so a note
-- never stops an account from being removed.

create table public.handover_notes (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings (id),
  kind text not null check (kind in ('refused', 'problem')),
  note text not null,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index handover_notes_booking on public.handover_notes (booking_id, kind, created_at);

alter table public.handover_notes enable row level security;
revoke all on public.handover_notes from anon, authenticated;
grant select on public.handover_notes to authenticated;
grant all on public.handover_notes to service_role;

-- The host test is the one host_bookings uses (current_host_id(): the signed-in
-- user's approved host account owns the booking). The view reads bookings with
-- its owner's rights, which the renter's own row level security cannot widen.
create policy "admins and the car's host read handover notes" on public.handover_notes
  for select to authenticated
  using (
    public.is_admin()
    or exists (select 1 from public.host_bookings hb where hb.id = handover_notes.booking_id)
  );

-- ---------------------------------------------------------------------------
-- Copy what the old columns hold, then blank them.
-- ---------------------------------------------------------------------------
insert into public.handover_notes (booking_id, kind, note, created_at)
select b.id, 'refused', b.handover_refused_note, coalesce(b.handover_refused_at, b.updated_at, now())
from public.bookings b
where b.handover_refused_note is not null
  and btrim(b.handover_refused_note) <> '';

insert into public.handover_notes (booking_id, kind, note, created_by, created_at)
select h.booking_id, 'problem', h.problem_note, h.recorded_by, coalesce(h.completed_at, h.recorded_at)
from public.handovers h
where h.problem_note is not null
  and btrim(h.problem_note) <> '';

update public.bookings
set handover_refused_note = null
where handover_refused_note is not null;

update public.handovers
set problem_note = ''
where problem_note is not null
  and problem_note <> '';
