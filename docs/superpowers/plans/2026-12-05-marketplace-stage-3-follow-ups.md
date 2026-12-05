# Marketplace stage 3: follow-ups

What the reviews of stage 3 (KLIA and address delivery, foreign drivers, payment choice) found and left unfixed. None of it blocks the release. The first list should be done before many cars turn KLIA or delivery on.

Plan: `docs/superpowers/plans/2026-12-05-marketplace-stage-3-places-and-foreign-renters.md`.

## Before KLIA or delivery is offered widely

- The limits on address look-ups key on Cloudflare's `cf-connecting-ip`. They hold only if the server accepts traffic from Cloudflare alone; if Coolify's proxy can be reached directly, a script can send a new header each time. Firewall the origin to Cloudflare's address ranges (or turn on Authenticated Origin Pulls). The Google quotas and budget alert in the README are the backstop meanwhile.
- Renters behind one shared mobile address (carrier NAT) share one allowance of 20 priced addresses a minute. Unlikely to matter at this size.

- An admin can empty a KLIA meeting-point instruction while cars have KLIA on, and saving a business car with KLIA on only warns when the instructions are empty. The renter's "ready for pickup" email then has no meeting text. Refuse emptying an instruction while any car has KLIA on, or warn in Handover places.
- Publishing an agreement template without the place placeholders regenerates unsigned agreements of KLIA or delivery bookings without their places. Handover places warns; the admin must not do it.
- The agreement draft says the delivery fees were "paid at booking"; for a request-first booking they are paid when the request is accepted. Fix the wording when reviewing the drafts.
- The test of an address abroad reuses the dates the first test booked, so its "no Pay now" check passes for the wrong reason. Use other dates.
- The address search does not pass its session token to the place lookup, so each picked address is billed as its own session (a little extra spend). Its comment says otherwise.
- The address search lacks combobox roles for screen readers.

## Money

- A rental refund taken off a host's earning counts earlier refunds that are still pending; the gap is small and bounded.
- A 0% rental refund email does not explain why only the delivery came back (each line is still shown).
- After a manual refund the split between rental and delivery on the renter's page is shown as computed, not as refunded.
- `cancellation_outcome` is typed loosely; `storedOutcome` checks it at run time.
- An admin moving a delivery booking to another car keeps the original fees and the flight time.
- A no-show refunds the delivery fees even when the host drove to KLIA (the spec's rule; the owner may want to change it).

## Drivers

- A MyKad driver submitted through the old image in the minutes between the migrations and the new image has no countries, and needs a correction before approval. Deploy the image straight after the migrations.
- The agreement's signer IP falls back to the first `x-forwarded-for` hop when Cloudflare's header is missing (never in production).

- Replacing the licence keeps an earlier permit waiver; re-approval is forced and the review page shows the waiver.
- The waive form is shown even when a permit has been uploaded.
- The nationality field is cut to two characters on the server; only the select sends it, and the code is still checked.
- Timor-Leste is not counted as ASEAN until JPJ says it is.
- Drivers approved before the release keep their approval without countries (plan rule); they are asked on their next edit.

## Pages and wording

- On a booking page refused for a changed price, pressing again repeats the refusal; the reload link is shown.
- A refused leg is not named in the refusal message.
- Payment radios go back to FPX after a failed action.
- A pay window that is nearly closed gets the generic message.
- Saving a flight without a change still says "host told".
- The arrival time field has no minimum; KLIA instructions are hidden on an address pickup; the admin's flight email gives the time in English only.
- `isKlia` is written four times and the host's locale is rebuilt in one place.
- The settings page ignores the error of reading the published agreement (only a misleading warning).
- The placeholder guard matches only unspaced placeholders.
- The book page and the sign-in link build the `/book` URL in two places.

## Tests

- No test pins the 5-second Maps timeout or the `MAPS_FAKE` line; the off-mode test does not check that no geocode was called; one refusal loop does not check its message; the anonymous `home_lat` test passes by privilege only.
- The 12-hour flight boundary is not tested exactly; the price-changed test does not change a fee; `chosenPlaces`, the payment radios and the waiver have no browser test; the tie-break in refund deductions uses hard-coded fees.
- `places.spec`: cleanup deletes the admin first (it likely survives on the local stack) and ignores errors; the trip is built by hand; `settled()` uses network idle as a hydration signal.
- In SQL and TypeScript, a flight time without a zone, a distance like "12001.0" and non-string JSON values are read differently. The app never sends them.
- `checkout-charge.test.ts` shares one mocked address's 20 look-ups across the file and uses `Math.random()` in a header; a later address test in that file would be refused.
- The home page now reads the published agreements on every load to decide whether to show the KLIA and delivery filters; cache it if the home page gets busy.
- `Booking.total_sen` and `legFeeSen` comments are out of date.
