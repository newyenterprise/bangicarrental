-- Bangi Car Rental: the fees have been looked at by an admin.
-- The renter service fee and the host commission start at 5% and 10%. Community
-- bookings may not open until an admin has saved the fees form at least once, so
-- the numbers are a choice and not just the starting values. Only that save sets
-- this to true; nothing sets it back.
alter table public.app_settings
  add column fees_confirmed boolean not null default false;
