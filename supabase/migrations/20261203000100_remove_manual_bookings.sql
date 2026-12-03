-- Every booking now goes through the site. Bookings added by hand are removed;
-- bookings.source = 'manual' and payments.provider = 'manual' stay valid so
-- past records still load.
drop function if exists public.create_manual_booking(uuid, timestamptz, timestamptz, text, text, text, text, int, int, uuid);
