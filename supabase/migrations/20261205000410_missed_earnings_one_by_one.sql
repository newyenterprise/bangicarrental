-- Bangi Car Rental: the scheduled catch-up of host earnings handles each booking
-- on its own, and leaves a trace of every booking it cannot record.
--
-- record_missed_host_earnings (20261204000500) recorded the earnings of up to
-- p_limit returned community bookings in one statement: one booking whose
-- earning failed to record raised an error that undid the whole batch, and the
-- same booking came first again on the next run, so no earning was caught up
-- at all. Now:
-- 1. Each booking is tried in a block of its own. A failure is undone for that
--    booking only; the rest go on, and it is tried again on the next run.
-- 2. A failure is written to the audit log as host_earning.catch_up_failed,
--    with the booking and the error code (SQLSTATE) only, once per booking per
--    Kuala Lumpur day, so the admin's audit page shows it without a row a
--    minute. It is also raised as a notice. A trace that cannot be written is
--    skipped: it never undoes the bookings already caught up.
-- 3. Bookings that failed in the last day come after the others, so bookings
--    that keep failing can never fill every batch.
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
  v_state text;
  v_today date := (now() at time zone 'Asia/Kuala_Lumpur')::date;
begin
  for v_id in
    select b.id
    from public.bookings b
    join public.hosts h on h.id = b.host_id
    where b.rental_status = 'returned'
      and not h.is_business
      and b.host_earnings_sen > 0
      and not exists (select 1 from public.host_ledger l where l.idempotency_key = 'earning:' || b.id::text)
    order by
      exists (
        select 1 from public.audit_log a
        where a.booking_id = b.id
          and a.action = 'host_earning.catch_up_failed'
          and a.created_at > now() - interval '1 day'
      ),
      b.updated_at
    limit greatest(coalesce(p_limit, 0), 0)
  loop
    begin
      if public.record_host_earning(v_id) = 'recorded' then
        v_recorded := v_recorded + 1;
      end if;
    exception when others then
      -- The block's own work is already undone here; the trace is written outside it, in a block of its own, so a
      -- trace that cannot be written is skipped and never undoes the bookings already caught up in this run.
      v_state := sqlstate;
      raise notice 'record_missed_host_earnings: booking % skipped (%)', v_id, v_state;
      begin
        if not exists (
          select 1 from public.audit_log a
          where a.booking_id = v_id
            and a.action = 'host_earning.catch_up_failed'
            and (a.created_at at time zone 'Asia/Kuala_Lumpur')::date = v_today
        ) then
          insert into public.audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata)
          values (null, 'system', 'host_earning.catch_up_failed', v_id, 'booking', v_id::text,
                  jsonb_build_object('sqlstate', v_state));
        end if;
      exception when others then
        null;
      end;
    end;
  end loop;
  return v_recorded;
end;
$$;
