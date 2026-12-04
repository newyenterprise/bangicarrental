-- Bangi Car Rental: the scheduled catch-up of host earnings handles each booking
-- on its own.
--
-- record_missed_host_earnings (20261204000500) recorded the earnings of up to
-- p_limit returned community bookings in one statement: one booking whose
-- earning failed to record raised an error that undid the whole batch, and the
-- same booking came first again on the next run, so no earning was caught up
-- at all. Each booking is now tried in a block of its own. A failure is raised
-- as a notice (the booking and the error code, nothing else), that booking is
-- skipped and the rest go on; it is tried again on the next run.
--
-- Replaced in place with the same argument and return type, so its grants
-- (service_role only) carry over.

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
    begin
      if public.record_host_earning(v_id) = 'recorded' then
        v_recorded := v_recorded + 1;
      end if;
    exception when others then
      raise notice 'record_missed_host_earnings: booking % skipped (%)', v_id, sqlstate;
    end;
  end loop;
  return v_recorded;
end;
$$;
