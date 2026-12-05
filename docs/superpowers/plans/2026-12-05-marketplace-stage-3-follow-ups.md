# Marketplace stage 3: follow-ups

What the reviews of stage 3 (KLIA and address delivery, foreign drivers, payment choice) found and left unfixed. None of it blocks the release. The first list should be done before many cars turn KLIA or delivery on.

Plan: `docs/superpowers/plans/2026-12-05-marketplace-stage-3-places-and-foreign-renters.md`.

## Before KLIA or delivery is offered widely

- The limits on address look-ups count a visitor by Cloudflare's `cf-connecting-ip` only when the connection that reached Traefik came from one of Cloudflare's own addresses, taken from the last `x-forwarded-for` hop (Traefik appends the peer there; `x-real-ip` is not used, because coolify-proxy's `trustedIPs` makes it keep a client-written one on the Cloudflare path). So they hold without a firewall on the origin, as long as the `trustedIPs` list in coolify-proxy stays Cloudflare-only and Traefik keeps appending the peer. Refresh `src/lib/cloudflare-ips.ts` if Cloudflare publishes new ranges. The Google quotas and budget alert in the README remain the backstop.
- Renters behind one shared mobile address (carrier NAT) share one allowance of 20 priced addresses a minute. Unlikely to matter at this size.
- The agreement draft says the delivery fees were "paid at booking"; for a request-first booking they are paid when the request is accepted. Fix the wording when reviewing the drafts.

## Money

- A rental refund taken off a host's earning counts earlier refunds that are still pending; the gap is small and bounded.
- A 0% rental refund email does not explain why only the delivery came back (each line is still shown).
- After a manual refund the split between rental and delivery on the renter's page is shown as computed, not as refunded.
- `cancellation_outcome` is typed loosely; `storedOutcome` checks it at run time.
- An admin moving a delivery booking to another car keeps the original fees and the flight time.
- A no-show refunds the delivery fees even when the host drove to KLIA (the spec's rule; the owner may want to change it).

## Drivers

- A MyKad driver submitted through the old image in the minutes between the migrations and the new image has no countries, and needs a correction before approval. Deploy the image straight after the migrations.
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
- The book page and the sign-in link build the `/book` URL in two places.

## Tests

- No test pins the 5-second Maps timeout or the `MAPS_FAKE` line; the off-mode test does not check that no geocode was called; one refusal loop does not check its message; the anonymous `home_lat` test passes by privilege only.
- The 12-hour flight boundary is not tested exactly; the price-changed test does not change a fee; `chosenPlaces`, the payment radios and the waiver have no browser test; the tie-break in refund deductions uses hard-coded fees.
- `places.spec`: the trip is built by hand; `settled()` uses network idle as a hydration signal.
- In SQL and TypeScript, a flight time without a zone, a distance like "12001.0" and non-string JSON values are read differently. The app never sends them.
- `checkout-charge.test.ts` shares one mocked address's 20 look-ups across the file and uses `Math.random()` in a header; a later address test in that file would be refused.
- The home page now reads the published agreements on every load to decide whether to show the KLIA and delivery filters; cache it if the home page gets busy.
- `Booking.total_sen` and `legFeeSen` comments are out of date.
