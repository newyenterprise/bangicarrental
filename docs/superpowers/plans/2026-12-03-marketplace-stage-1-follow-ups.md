# Marketplace stage 1: follow-ups

Stage 1 (hosts and listings) is merged to `main` at `4457143`. This file lists what the reviews found and deliberately left for later, so stage 2 planning can pick it up. The design is in `docs/superpowers/specs/2026-12-03-community-marketplace-design.md`.

## Before deploying stage 1

The deploy steps and the pre-flight and post-deploy queries are in `README.md` ("Deploying a change"). In short:

1. Link the Supabase CLI to the Bangi project and repair the migration history as the README describes.
2. Run the pre-flight queries. Record cash payments for any upcoming hand-made booking first.
3. Take a database backup. Switch live payments off and wait for pending checkouts to clear.
4. `pnpm db:push`, then deploy the new image in Coolify straight away. The old image does not work with the new database.
5. Run the post-deploy checks, then switch live payments back on.

## Fix before community bookings are switched on (stage 2)

- ~~**Listing photos:** content-credential data (JPEG APP11, PNG `caBX`, WebP C2PA chunks) is not stripped and can carry a location. GPS, XMP and text chunks are already removed. `src/lib/image-metadata.ts`.~~ Done in stage 2B.
- ~~**Listed cars change without review:** a host can replace the photos or rewrite the description of a listed car with no admin review.~~ Done in stage 2B: the admin is emailed (`admin_listing_changed`, once per car per hour) and the car stays listed.
- ~~**Host notes visible to renters:** a renter can read `bookings.handover_refused_note` and `handovers.problem_note` for their own booking through the API. The pages do not show them.~~ Done in stage 2B: the notes are in `handover_notes` (`20261205000400`), which only admins and the car's host read.
- ~~**Host applications:** an upload can race an approval; superseding an old document ignores a query error; a settings save can report success when nothing was saved; editing a waiting application moves it to the back of the queue; the postcode is not rechecked at approval.~~ Done in stage 2B.
- ~~**No email when a car is suspended.** The host sees the reason on the car page only.~~ Done in stage 2B (`listing_suspended`, with the reason).
- **No guard on pausing or suspending the last car of a car type.**
- ~~**Home search** shows the business's pickup area as the location for every car.~~ Done in stage 2B: it says the location is shown on each car.
- ~~**Host booking email** names the car type, not the specific car.~~ Done in stage 2B: every email to a booking's host names the registration number too.
- ~~**Cleanup script** deletes every occupancy row on a test host's car, not only blocks. Harmless while community cars cannot be booked. `scripts/cleanup-test-data.mjs`.~~ Done in stage 2B (`scripts/cleanup-blocks.mjs`).

## Small defects

- ~~**Agreement page:** when the agreement is created while the renter opens `/bookings/{id}/agreement`, the page can say there is no agreement until it is reloaded. The booking page has the fix; this page reads through a different function. `src/app/(site)/bookings/[id]/agreement/page.tsx`.~~ Done in stage 2B (`agreementsForSigning`).
- **Renaming the business** in Settings changes the name in agreements. Agreements made after this release for upcoming business bookings are then regenerated the next time they are checked, and the renter must sign again. The settings page does not warn about this.
- ~~**Driver review:** if the rollback of a decision row fails, a decision row is left without a driver change. `src/app/admin/review/actions.ts`.~~ Done in stage 2B: the admin is told and the audit log names the row.
- **Adding an approved driver to a signed booking** when no agreement template is published leaves the old signed agreement current.
- ~~**Document upload** stores the new file before withdrawing the driver's approval, a very short window in which an admin could approve a file they have not seen.~~ Done in stage 2B.
- ~~**`claimBookings`** stops at the first claimed booking with a main driver, even when that driver could not be claimed.~~ Done in stage 2B.
- **Driver selection** on a booking is several database calls, not one, and needs JavaScript.
- **A driver created from a booking page** is not ticked onto that booking automatically. There is no "delete this driver from my account".
- **Handover:** correcting the pickup mileage is not checked against an existing return reading. Hosts get one "not ready" message that does not say which condition is missing.
- **Erasing a user** who has bookings fails until their bookings are deleted first (documented in the README).

## Housekeeping

- The pickup-readiness rule exists in four places: `booking_drivers_ready()`, the `host_bookings` view, `computeBookingState` and `src/lib/handover.ts`. They agree today. Only the view is pinned by a test.
- Unused but kept for old data: `vehicles.active`, the price and buffer columns on `vehicle_models`, `drivers.booking_id`, `drivers.is_primary`, `app_settings.rates_confirmed` and `deposit_confirmed`.
- `preview` and `bookable` car types now differ only in how a type with no cars is shown.
- Row level security policies call their helper functions once per row. Wrapping them in `(select ...)` is faster.
- A dated search on the home page makes two database calls per car.
- The browser tests cannot delete their own accounts; run `pnpm cleanup:test-data` after them.

## Deferred by design

Fees, commission, payouts, the online deposit, cancellation presets, request-first booking, cancelling at the verification deadline and host cancellation penalties are stage 2. KLIA, address delivery and foreign renters are stage 3. Monthly rentals are stage 4. Reviews and damage claims are stage 5.
