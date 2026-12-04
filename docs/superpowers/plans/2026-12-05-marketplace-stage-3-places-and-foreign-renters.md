# Marketplace Stage 3: Handover Places, Foreign Renters and Payment Choice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A renter can collect and return a car at the host's location, at KLIA Terminal 1 or 2, or at an address they pick, for fees the host sets under the owner's caps; drivers with foreign licences are checked for an international driving permit; and the renter chooses FPX or card at checkout.

**Architecture:** The renter's choice of places travels as one JSON value, the trip. A new SQL function prices a trip on top of the existing quote and a new booking function stores it, so the functions the live site uses today are left as they are. Road distance comes from Google Maps through one server module that never runs in the browser. Without a Maps key the address option is not offered. Foreign drivers gain two country fields and a third document slot, the permit, stored as a variant of the licence document so no existing check constraint changes.

**Tech Stack:** Next.js 16.4.6, React 19, Supabase, Billplz and Stripe, Google Maps Platform (Places API (New), Geocoding API, Routes API) over `fetch`, zod, vitest with PGlite, Playwright, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-03-community-marketplace-design.md`: "Where the car changes hands", "Price", "Paying", "Checking renters" (foreign drivers), "Cancelling" (delivery fees always come back), stage 3 in "Stages". Stage 2B is merged and deployed (`main` at `315c38e`); its follow-ups are `docs/superpowers/plans/2026-12-05-marketplace-stage-2b-follow-ups.md`.

## Global Constraints

- Read the relevant guide in `node_modules/next/dist/docs/` before writing any Next.js code (`AGENTS.md`), in particular route handlers before Task 1.
- Work on the branch `marketplace-stage-3`. Migrations are new files numbered from `20261206000100`. Never edit a migration up to `20261205000500`: all of them are applied to production.
- Every screen string and email exists in Malay and English. Renter-facing strings go in `src/lib/i18n/ms.ts` and `en.ts`; admin and host pages use the inline `L('BM','EN')` pattern they already use.
- Times are Asia/Kuala_Lumpur (`src/lib/time.ts`). Money is integer sen (`src/lib/money.ts`). A distance is integer metres; kilometres for a fee are `ceil(metres / 1000)`.
- Writes use `createServiceClient()` after an explicit permission check. Every action calls `audit()`. Never write bank account numbers, ID numbers or a renter's delivery address to the audit log or a log line; an address may appear in emails to the host and the renter of that booking only.
- Host pages read bookings and drivers only through the views `host_bookings` and `host_booking_drivers` with `createUserClient()`.
- Production migrations go through a connector that refuses `DROP FUNCTION`, `DROP CONSTRAINT`, `DROP INDEX`, any `DELETE` (even in a function body or a comment, including the word "deleted"), and an `UPDATE` without `WHERE`. So:
  - never change an existing function's argument list; add a new function with a new name and leave the old one working;
  - never alter an existing check constraint; add a new column with its own check;
  - a view gains columns only at the end, with `create or replace view`, keeping its options (`security_barrier`);
  - every `update` in a migration has a `WHERE`.
- New SQL functions are executable by `service_role` only. New tables and views revoke all from `anon, authenticated` before granting `select`.
- The old booking functions (`quote_vehicle`, `create_vehicle_hold`, `create_vehicle_request`, `place_vehicle_booking`) keep working unchanged, so the image running before this release still books between the migrations and the deploy. A booking they make has both places at the host and no fees.
- The Google Maps key is `GOOGLE_MAPS_API_KEY`, read only through `src/lib/env.ts` on the server. No `NEXT_PUBLIC_` variable, no Maps JavaScript in the browser, no change to the security headers.
- Commands: `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm build`. Integration and browser tests run only with `pnpm test:local` (never plain `pnpm test:e2e` or `pnpm test:integration`, never `pnpm db:push`). Run `rm -rf .next` after a build before `pnpm test:local`, and never typecheck or build while `pnpm test:local` runs. Never read or print `.env.local` or `.env.rehearsal`.
- Commit messages: one plain sentence in the repository's style, ending with the attribution line the session gives.

## Rules decided for this plan

These follow the spec where it speaks and are the designer's calls elsewhere. The owner can change any of them.

- **Places.** Each direction is one of `host`, `klia_t1`, `klia_t2`, `address`. Pickup and return are chosen separately. `host` is always offered and free.
- **KLIA.** A car offers KLIA when the host turns it on and sets one fee per direction (the same for T1 and T2), at most `klia_fee_cap_sen` (RM80 to start). A KLIA pickup needs a flight number and an arrival time no later than the pickup time and no earlier than 12 hours before it. A KLIA return takes an optional departure flight number. The renter can correct flight details on their booking until 2 hours before pickup; the host is emailed each time. Meeting-point instructions per terminal, in both languages, are settings; a host cannot turn KLIA on while any of the four is empty.
- **Address delivery.** A car offers it when the host turns it on and sets a base fee, a fee per km and a maximum distance, each at most the owner's cap (`delivery_base_fee_cap_sen` RM30, `delivery_per_km_cap_sen` RM2, `delivery_max_km_cap` 50 km to start). The quote applies the lower of the car's value and the cap, so a lowered cap takes effect at once. Fee per direction = base + per km × ceil(road metres / 1000). The car's home location is geocoded from its address and postcode when it is saved with delivery on; a car whose address cannot be found cannot turn delivery on. The renter's address must be a place picked from suggestions, in Malaysia.
- **Never a guessed distance.** If Google is unavailable, not configured, finds no route, or the place is outside Malaysia, the address option is refused for that quote with a message saying why. Distances are not cached: each quote and each booking asks Google again.
- **Price drift.** The booking function takes the total the renter was shown. If the total it works out differs (the host changed a fee, the road distance changed), it refuses with `PRICE_CHANGED`, and the page shows the new quote. The renter is never charged an amount they were not shown.
- **Money.** Delivery fees go to the host in full: `host_earnings_sen = rental − commission + delivery fees`. The service fee is a percentage of the rental only. `total_sen = rental + service fee + delivery fees + deposit`.
- **Cancelling.** Delivery fees always come back, whoever cancels, including a no-show (the spec says so; the owner may later want the host to keep a leg already driven). A cancellation's kept part never includes delivery fees.
- **Refunds of delivery fees.** They use the existing `rental` refund purpose, whose cap becomes rental + delivery fees (adding a purpose would mean changing a check constraint). When a rental-purpose refund is deducted from a host's earning, the amount counts against the rental first (deducted less commission) and anything beyond the rental is delivery (deducted in full).
- **Privacy of the address.** The host sees the place kind and distance on a request; the full address only once the booking is confirmed, as with the renter's phone.
- **Agreement.** The agreement shows both places and the delivery fees. KLIA and address are offered only while the published template in both languages contains `{{pickup_place}}`, `{{return_place}}` and `{{delivery_fees}}`.
- **Foreign drivers.** Every new or edited driver records a nationality and a licence country (ISO 3166-1 alpha-2). A licence country outside ASEAN needs an international driving permit document. ASEAN here is BN, KH, ID, LA, MY, MM, PH, SG, TH, VN (Timor-Leste is left out until the owner confirms with JPJ). The rule follows the licence country, not the nationality. The reviewing admin can waive the permit with a reason. Changing either country on an approved driver withdraws the approval, as any other change does. Existing MyKad drivers are backfilled as MY/MY; passport drivers are left empty and asked on their next edit.
- **Payment choice.** The renter picks FPX (Billplz) or card (Stripe) at checkout when both are configured in the same mode (test or live). With one configured there is no choice and nothing changes. A chosen provider that fails is not silently swapped for the other: the renter is told and can pick the other.

## Review Focus

1. Google answers slowly or with an error while a renter picks an address: the address option is refused with a reason, the fee is never estimated, and the rest of the quote still works. (Tasks 1, 4)
2. The host raises the KLIA fee between the renter's quote and their checkout: the booking is refused with `PRICE_CHANGED` and the new total is shown; no payment starts for the old total. (Tasks 3, 4)
3. A renter cancels a booking with KLIA pickup and address return under Moderate, 2 days before pickup: half the rental, all of both delivery fees and the deposit come back, the host earns the kept half less commission and nothing for delivery. (Task 7)
4. A Malaysian citizen with a UK licence and a Singaporean with a Singapore licence: the first needs a permit, the second does not. (Task 9)
5. The image of the previous release keeps booking between the migrations and the deploy: its bookings have host places and no fees, and the new pages show them correctly. (Tasks 3, 6)

## File Structure

| File | Responsibility |
|---|---|
| `src/lib/maps.ts` | Google Maps calls (autocomplete, place details, geocode, road distance) and the fake used locally |
| `src/lib/rate-limit.ts` | In-memory limit per client for the suggestions route |
| `src/app/api/places/autocomplete/route.ts` | Address suggestions for the book page |
| `src/lib/trip-rules.ts` | Pure rules: trip shape, fees, flight checks, place labels |
| `src/lib/trip.ts` | Resolving the renter's choices into a trip (distance from Google) for the quote and the booking |
| `src/lib/countries.ts` | ISO country codes, names in both languages, ASEAN, the permit rule |
| `supabase/migrations/20261206000100_handover_places.sql` | Caps and KLIA instructions in settings, car options, `public_vehicles` columns |
| `supabase/migrations/20261206000200_trip_booking.sql` | Booking place columns, `trip_fees`, `quote_trip`, `book_vehicle`, `host_bookings` columns |
| `supabase/migrations/20261206000300_delivery_refunds.sql` | `request_booking_refund` cap includes delivery fees |
| `supabase/migrations/20261206000400_agreement_place_drafts.sql` | Agreement drafts naming the places and delivery fees |
| `supabase/migrations/20261206000500_foreign_drivers.sql` | Driver countries, permit waiver, document variant, `host_booking_drivers` column |

---

### Task 1: Google Maps module and address suggestions

**Files:**
- Create: `src/lib/maps.ts`, `src/lib/rate-limit.ts`, `src/app/api/places/autocomplete/route.ts`
- Modify: `src/lib/env.ts` (key and mode), `scripts/local-stack.mjs` (write `MAPS_FAKE=1` into `.env.rehearsal`), `.env.example` (add `GOOGLE_MAPS_API_KEY=` and `MAPS_FAKE=` with a comment), `src/proxy.ts` only if its matcher would refresh the session on the new route needlessly (leave it if harmless)
- Test: `tests/unit/maps.test.ts`, `tests/unit/rate-limit.test.ts`, `tests/unit/places-route.test.ts`

**Interfaces:**
- Produces, in `src/lib/maps.ts`:
  - `type LatLng = { lat: number; lng: number }`
  - `type MapsMode = 'off' | 'fake' | 'live'`; `mapsMode(): MapsMode` (`live` when `GOOGLE_MAPS_API_KEY` is set, else `fake` when `MAPS_FAKE === '1'`, else `off`)
  - `class MapsUnavailable extends Error` (Google not configured, timed out, or answered with an error)
  - `autocomplete(input: string, sessionToken: string, locale: 'ms' | 'en'): Promise<{ placeId: string; text: string }[]>`: Places API (New) `POST https://places.googleapis.com/v1/places:autocomplete`, `includedRegionCodes: ['my']`, `languageCode` from the locale, at most 5 results
  - `placeDetails(placeId: string, sessionToken?: string): Promise<{ placeId: string; address: string; location: LatLng; countryCode: string } | null>`: `GET https://places.googleapis.com/v1/places/{id}` with field mask `id,formattedAddress,location,addressComponents`; `null` for an unknown place
  - `geocode(address: string): Promise<LatLng | null>`: Geocoding API with `components=country:MY`; `null` when nothing is found
  - `roadDistanceMeters(from: LatLng, to: LatLng): Promise<number | null>`: Routes API `POST https://routes.googleapis.com/directions/v2:computeRoutes`, `travelMode: DRIVE`, field mask `routes.distanceMeters`; `null` when there is no route
  - Every live call uses `AbortSignal.timeout(5000)` and throws `MapsUnavailable` on a network error, timeout or non-2xx answer. The key goes in the `X-Goog-Api-Key` header (the Geocoding API takes it as the `key` parameter); it is never logged.
  - The fake (`fake` mode) has a fixed list of about six Malaysian places (two in Bangi, one in Kajang, one in Putrajaya, one in Kuala Lumpur, one in Johor Bahru) with ids `fake:bangi-1` and so on; `autocomplete` filters them by the input (case-insensitive substring, any input of 3+ characters returns at least the first), `placeDetails` returns them with `countryCode: 'MY'` plus one id `fake:singapore` with `countryCode: 'SG'`, `geocode` returns the Bangi coordinates for any address containing a 5-digit postcode starting `43`, else `null`, and `roadDistanceMeters` returns `round(haversine × 1.3)`.
- Produces, in `src/lib/rate-limit.ts`: `takeToken(key: string, limit: number, windowMs: number, now?: number): boolean` (fixed window per key; at most 10 000 keys kept, oldest dropped).
- Produces the route `GET /api/places/autocomplete?q=&token=&locale=` returning `{ suggestions: { placeId, text }[] }`, or `{ suggestions: [], unavailable: true }` when the mode is `off` or Google failed. It answers 400 for `q` shorter than 3 or longer than 120 characters or a `token` that is not 8–64 characters of `[A-Za-z0-9_-]`, and 429 after 30 requests a minute from one client (key: first address of `x-forwarded-for`, else `'unknown'`).

- [ ] **Step 1: Write the failing tests.** `maps.test.ts` mocks `global.fetch` and covers: the autocomplete request body has `includedRegionCodes: ['my']` and the key header; a 500 answer throws `MapsUnavailable`; an aborted fetch throws `MapsUnavailable`; `roadDistanceMeters` returns `routes[0].distanceMeters` and `null` for `{ routes: [] }`; `placeDetails` reads the country from the `country` address component; `mapsMode()` for each env combination; the fake's `fake:singapore` has `countryCode: 'SG'`. `rate-limit.test.ts`: 30 tokens pass, the 31st fails, a new window passes. `places-route.test.ts` (call the exported `GET` with a `Request`): short `q` gives 400, `off` mode gives `unavailable: true`, the 31st call gives 429.
- [ ] **Step 2: Run them and see them fail.** `pnpm vitest run tests/unit/maps.test.ts tests/unit/rate-limit.test.ts tests/unit/places-route.test.ts`
- [ ] **Step 3: Implement** the three files and the env changes above.
- [ ] **Step 4: Run the tests, `pnpm typecheck` and `pnpm lint`.** All pass.
- [ ] **Step 5: Commit.**

### Task 2: Handover options on the car and in settings

**Files:**
- Create: `supabase/migrations/20261206000100_handover_places.sql`
- Modify: `src/lib/types.ts` (`Settings`, `Vehicle`, `PublicVehicle`), `src/app/admin/settings/actions.ts` and `page.tsx` (a new section "Handover places"), `src/lib/host/listings.ts` (`CarFields`, `saveCar`), `src/lib/host/car-form.ts`, `src/app/host/cars/[id]/CarForm.tsx`, `src/lib/catalogue.ts` (`CAR_COLUMNS`, `CarFilters`, `listPublicCars`), `src/app/(site)/page.tsx` (two filters), `src/app/(site)/cars/[id]/page.tsx` (show the options and fees)
- Test: `tests/db/places.test.ts` (new), `tests/unit/host-listings.test.ts` or the existing listings unit test file, `tests/unit/catalogue.test.ts` if it exists, else add the filter cases to a new `tests/unit/place-filters.test.ts`

**Interfaces:**
- Migration adds to `app_settings`: `klia_fee_cap_sen int not null default 8000 check (klia_fee_cap_sen between 0 and 100000)`, `delivery_base_fee_cap_sen int not null default 3000 check (… between 0 and 100000)`, `delivery_per_km_cap_sen int not null default 200 check (… between 0 and 10000)`, `delivery_max_km_cap int not null default 50 check (… between 1 and 300)`, `klia_t1_instructions_ms`, `klia_t1_instructions_en`, `klia_t2_instructions_ms`, `klia_t2_instructions_en` (all `text not null default ''`).
- Migration adds to `vehicles`: `klia_enabled boolean not null default false`, `klia_fee_sen int not null default 0 check (klia_fee_sen >= 0)`, `delivery_enabled boolean not null default false`, `delivery_base_fee_sen int not null default 0 check (>= 0)`, `delivery_per_km_sen int not null default 0 check (>= 0)`, `delivery_max_km int not null default 0 check (delivery_max_km between 0 and 300)`, `home_lat double precision`, `home_lng double precision`.
- Migration replaces `public_vehicles` (newest definition: `20261203000900_final_fixes.sql:75`) with the same columns and filter plus, at the end: `klia_enabled`, `klia_fee_sen`, `delivery_enabled`, `delivery_base_fee_sen`, `delivery_per_km_sen`, `delivery_max_km`. Never the home coordinates.
- `saveCar` validates, for the host (an admin gets warnings, as for prices): KLIA on needs a fee from RM0 to the cap and all four KLIA instruction settings non-empty; delivery on needs each value within its cap and a maximum distance of at least 1 km; when delivery is on and the address, postcode or `delivery_enabled` changed (or the coordinates are empty), it geocodes `address + ', ' + postcode + ', Malaysia'` with `geocode()` and stores the coordinates; `null` gives the field error "The car's address could not be found on the map"; `MapsUnavailable` or mode `off` gives "Address delivery cannot be turned on right now". None of these fields is in `REVIEWED_FIELDS` or the unreviewed-change alert.
- Settings: a new `PlacesSettings` zod object and `savePlacesSettingsAction` in `src/app/admin/settings/actions.ts` (RM inputs converted to sen, audited with from/to values like `BOOKING_RULE_SETTINGS`), and a section on the page with the four caps and the four instruction texts, plus a line saying whether address delivery is available (`mapsMode()`: live, local test, or not configured, with "Add `GOOGLE_MAPS_API_KEY` in Coolify" in the last case).
- Search: `CarFilters` gains `klia?: boolean` and `delivery?: boolean`; the home page reads `klia=1` and `delivery=1` and shows two checkboxes in its GET form. The car page shows, when on, "KLIA T1/T2: RMx each way" and "Delivery to your address: RMbase + RMy/km, up to N km" (values after the caps).

- [ ] **Step 1: Write the failing tests.** `tests/db/places.test.ts` (PGlite): the new columns exist with their defaults; `public_vehicles` exposes `klia_enabled` and not `home_lat`; anon cannot select `home_lat` from `vehicles`. Unit tests of `saveCar` with a mocked `@/lib/maps`: KLIA on with an instruction setting empty is refused; a KLIA fee above the cap is refused; delivery on with a found address stores the coordinates; with `geocode` returning `null` it is refused with the field error; a change of only the price does not call `geocode`. A filter test: `klia: true` lists only cars with `klia_enabled`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement** the migration and the code above.
- [ ] **Step 4: Run `pnpm test`, `pnpm typecheck`, `pnpm lint`.** All pass.
- [ ] **Step 5: Commit.**

### Task 3: Pricing and storing a trip

**Files:**
- Create: `src/lib/trip-rules.ts`, `supabase/migrations/20261206000200_trip_booking.sql`
- Modify: `src/lib/types.ts` (`Quote` gains the trip fields; `Booking` and `HostBooking` gain the columns), `src/lib/pricing.ts` (`priceBreakdown` gains `delivery`)
- Test: `tests/unit/trip-rules.test.ts`, `tests/db/trip-booking.test.ts`, `tests/unit/pricing.test.ts` (extend)

**Interfaces:**
- `src/lib/trip-rules.ts`:
  - `type PlaceKind = 'host' | 'klia_t1' | 'klia_t2' | 'address'`; `PLACE_KINDS`
  - `type TripLeg = { place: PlaceKind; address?: string; place_id?: string; distance_m?: number }`
  - `type Trip = { pickup: TripLeg; return: TripLeg; flight_number?: string; flight_arrives_at?: string; return_flight_number?: string }`; `HOST_TRIP: Trip` (both legs `host`)
  - `normaliseFlightNumber(s: string): string | null` (upper case, inner spaces removed, must match `^[A-Z0-9]{2,3}[0-9]{1,4}[A-Z]?$`)
  - `flightArrivalIssue(arrivesAt: Date, startsAt: Date): 'after_pickup' | 'too_early' | null` (allowed: `startsAt − 12h ≤ arrivesAt ≤ startsAt`)
  - `type PlaceOptions = { kliaEnabled: boolean; kliaFeeSen: number; deliveryEnabled: boolean; baseFeeSen: number; perKmSen: number; maxKm: number }` and `effectiveOptions(car, settings): PlaceOptions` (the lower of each car value and its cap)
  - `legFeeSen(leg: TripLeg, o: PlaceOptions): number` (host 0; KLIA the fee; address base + perKm × ceil(m / 1000))
  - `tripIssue(trip: Trip, o: PlaceOptions, startsAt: Date): TripCode | null` with `type TripCode = 'KLIA_UNAVAILABLE' | 'DELIVERY_UNAVAILABLE' | 'TOO_FAR' | 'FLIGHT_REQUIRED' | 'FLIGHT_TIME' | 'INVALID_TRIP'`
  - `placeLabel(leg: TripLeg, locale: 'ms' | 'en'): string` ("Lokasi tuan rumah" / "Host's location", "KLIA Terminal 1", …, the address for `address`)
- Migration:
  - `bookings` gains `pickup_place text not null default 'host' check (pickup_place in ('host','klia_t1','klia_t2','address'))`, the same for `return_place`, `pickup_address text`, `pickup_place_id text`, `pickup_distance_m int check (pickup_distance_m >= 0)`, the same three for `return_`, `pickup_fee_sen int not null default 0 check (>= 0)`, `return_fee_sen int not null default 0 check (>= 0)`, `flight_number text`, `flight_arrives_at timestamptz`, `return_flight_number text`.
  - `trip_fees(p_vehicle_id uuid, p_trip jsonb, p_starts_at timestamptz) returns jsonb` → `{ pickup_fee_sen, return_fee_sen }`, applying exactly the rules of `tripIssue` and `legFeeSen` (raising the `TripCode` as the exception message) with the caps from `app_settings`. The distance is the server's (`distance_m`), trusted because only the service role can call it; an `address` leg without `distance_m`, `address` and `place_id` is `INVALID_TRIP`.
  - `quote_trip(p_vehicle_id uuid, p_starts_at timestamptz, p_ends_at timestamptz, p_renter_id uuid, p_trip jsonb) returns jsonb`: `quote_vehicle(...)` plus `trip` (the trip as stored), `pickup_fee_sen`, `return_fee_sen`, `delivery_fee_sen`, with `host_earnings_sen` and `total_sen` increased by the delivery fees. A null `p_trip` is the host trip.
  - `book_vehicle(p_vehicle_id uuid, p_starts_at timestamptz, p_ends_at timestamptz, p_name text, p_email text, p_phone text, p_locale text, p_renter_id uuid, p_cancellation_terms text, p_mode text, p_trip jsonb, p_expected_total_sen int) returns jsonb`: the body of `place_vehicle_booking` (newest: `20261205000310_request_windows.sql:22`) using `quote_trip`, refusing `PRICE_CHANGED` when `p_expected_total_sen` is not null and differs from the quote's `total_sen`, storing the place columns, and, for `p_mode = 'request'`, also queuing `host_request_received` and the `request.created` audit row exactly as `create_vehicle_request` does. Returns what `create_vehicle_request` returns (`host_respond_by` is null for an instant booking).
  - `host_bookings` (newest: `20261205000300_requests.sql:664`) gains at the end: `pickup_place`, `return_place`, `pickup_address` and `return_address` (each `case when b.status = 'confirmed' then … end`), `pickup_distance_m`, `return_distance_m`, `pickup_fee_sen`, `return_fee_sen`, `flight_number`, `flight_arrives_at`, `return_flight_number`.
  - Grants: the three new functions to `service_role` only.
- `priceBreakdown(q)` returns `{ rental, serviceFee, delivery, deposit, total }` with `delivery = (q.delivery_fee_sen ?? 0)`.

- [ ] **Step 1: Write the failing tests.** `trip-rules.test.ts`: `legFeeSen` for 12 001 m with base 1000 and per km 150 is `1000 + 13 × 150`; exactly 50 000 m with max 50 passes and 50 001 is `TOO_FAR`; KLIA pickup without a flight is `FLIGHT_REQUIRED`; arrival one minute after pickup is `after_pickup`, 12 h before is allowed, 12 h 1 min before is `too_early`; `normaliseFlightNumber(' mh 123 ')` is `MH123`; a cap below the car's fee wins. `trip-booking.test.ts` (PGlite): `quote_trip` with a KLIA pickup (fee 5000) and an address return (base 1000, per km 150, 12 001 m) adds 5000 + 2950 to `total_sen` and `host_earnings_sen` and leaves `service_fee_sen` as `quote_vehicle` gives it; `book_vehicle` with the matching expected total stores both places and fees; with a different expected total raises `PRICE_CHANGED` and stores nothing; KLIA on a car with KLIA off raises `KLIA_UNAVAILABLE`; `create_vehicle_hold` still works and stores `pickup_place = 'host'`; a request through `book_vehicle` queues `host_request_received`; `host_bookings` shows `pickup_address` only once the booking is confirmed; anon and authenticated cannot execute `book_vehicle`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `pnpm test`, `pnpm typecheck`, `pnpm lint`.** All pass.
- [ ] **Step 5: Commit.**

### Task 4: Choosing places on the book page

**Files:**
- Create: `src/lib/trip.ts`, `src/app/(site)/book/PlacePicker.tsx` (client), `src/app/(site)/book/AddressSearch.tsx` (client)
- Modify: `src/lib/catalogue.ts` (`getQuote` takes a trip), `src/app/(site)/book/page.tsx`, `src/app/(site)/book/CheckoutForm.tsx`, `src/app/(site)/book/actions.ts` (`startCheckout`, `requestBooking`), `src/lib/requests.ts` (`sendRequest`), `src/lib/booking-form.ts` (`readBookingForm` reads the trip and the expected total), `src/lib/payments.ts` (`createCheckoutSession` adds a delivery line), `src/lib/i18n/ms.ts`, `en.ts`
- Test: `tests/unit/trip.test.ts`, `tests/unit/checkout-charge.test.ts` (extend), `tests/unit/requests.test.ts` (extend)

**Interfaces:**
- `src/lib/trip.ts`:
  - `type TripInput = { pickup: PlaceKind; pickupPlaceId?: string; return: PlaceKind; returnPlaceId?: string; flightNumber?: string; flightArrivesAt?: string; returnFlightNumber?: string }`
  - `readTripParams(params: Record<string, string | undefined>): TripInput` (query parameters `pickup`, `pickup_pid`, `return`, `return_pid`, `flight`, `arrives`, `return_flight`; anything unknown is `host`)
  - `resolveTrip(input: TripInput, car: { id: string; home_lat: number | null; home_lng: number | null }): Promise<{ trip: Trip } | { code: TripCode | 'MAPS_UNAVAILABLE' | 'NOT_IN_MALAYSIA' | 'NO_ROUTE' | 'PLACE_NOT_FOUND' }>`: for each `address` leg it calls `placeDetails` then `roadDistanceMeters` from the car's home; the two legs share one lookup when they have the same place id; KLIA legs need no lookup.
- `getQuote(vehicleId, period, renterId, trip?: Trip)` calls `quote_trip` (the host trip when absent) and maps its codes into `KNOWN_CODES`.
- The book page reads the trip parameters, resolves them, and shows: a picker per direction (only the options the car offers and the agreement allows; see Task 8 for `placesAgreementReady`, which this task stubs as `true` until Task 8 replaces it), the address search for an `address` leg, flight fields for KLIA, the price breakdown with a "Delivery and collection" row, and a clear message for each code (for `TOO_FAR`: "This address is N km away by road; this car delivers up to M km"). Changing a choice reloads the page with new parameters (a GET form), so the quote is always the server's.
- `AddressSearch`: a text box that calls `/api/places/autocomplete` 300 ms after typing stops, with one session token per search, shows up to 5 suggestions, and on a pick sets the hidden `pickup_pid` or `return_pid` and submits the GET form. When the route says `unavailable`, it shows "Address search is not available right now".
- `CheckoutForm` posts the trip parameters and `expected_total` (the quote's `total_sen`). `startCheckout` and `requestBooking` resolve the trip again on the server, call `book_vehicle` with it and the expected total, and on `PRICE_CHANGED` return a state that tells the renter the price changed and shows the new total. They never call `create_vehicle_hold` or `create_vehicle_request` any more.
- `createCheckoutSession` adds a line "Penghantaran dan pengambilan / Delivery and collection" when `booking.pickup_fee_sen + booking.return_fee_sen > 0`; the lines still must add up to `total_sen`. `payForAcceptedRequest` charges the stored booking, so it needs only the line change.

- [ ] **Step 1: Write the failing tests.** `trip.test.ts` with `@/lib/maps` mocked: an address leg in Singapore gives `NOT_IN_MALAYSIA`; `MapsUnavailable` gives `MAPS_UNAVAILABLE`; no route gives `NO_ROUTE`; the same place id both ways calls `roadDistanceMeters` once; `readTripParams` turns `pickup=boat` into `host`. `checkout-charge.test.ts`: a booking with 7950 sen of delivery fees produces a delivery line and the lines add up to `total_sen`. `requests.test.ts` / a new action test: `startCheckout` passes `p_expected_total_sen` and, when the RPC raises `PRICE_CHANGED`, returns the price-changed state without creating a checkout.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `pnpm test`, `pnpm typecheck`, `pnpm lint`.** All pass.
- [ ] **Step 5: Commit.**

### Task 5: The renter picks FPX or card

**Files:**
- Modify: `src/lib/settings.ts` (`LaunchStatus.methods`), `src/app/(site)/book/CheckoutForm.tsx`, `src/app/(site)/book/actions.ts`, `src/lib/booking-form.ts`, `src/lib/requests.ts` (`payForAcceptedRequest`), `src/app/(site)/bookings/[id]/PayRequest.tsx` and its action, `src/lib/i18n/ms.ts`, `en.ts`
- Test: `tests/unit/payment-methods.test.ts`, extend `tests/unit/requests.test.ts`

**Interfaces:**
- `LaunchStatus` gains `methods: PaymentProvider[]`: the providers configured in the same mode as `provider`, `provider` first. `provider` and `backup` stay as they are for the code that reads them.
- `readBookingForm` returns `method: PaymentProvider | null` from the form field `method` (anything else is `null`).
- `chooseProviders(methods: PaymentProvider[], chosen: PaymentProvider | null): PaymentProvider[]` (pure, in `src/lib/settings.ts` or a small new file): with a valid choice, only that provider; with no choice, `methods` in order (today's behaviour of trying the backup).
- `CheckoutForm` and `PayRequest` show two radio choices, "FPX (perbankan dalam talian) / FPX (online banking)" and "Kad / Card", when `methods.length > 1`, FPX first and selected; nothing otherwise. A failed chosen provider gives "Payment by {method} is not available right now. Try the other method." and no checkout with the other.

- [ ] **Step 1: Write the failing tests** for `chooseProviders` (choice honoured, invalid choice ignored, no choice gives the fallback order), for `methods` (Billplz live and Stripe test gives only Billplz; both test gives both), and for `payForAcceptedRequest` with `stripe` chosen calling `createCheckout('stripe', …)` only.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `pnpm test`, `pnpm typecheck`, `pnpm lint`.** All pass.
- [ ] **Step 5: Commit.**

### Task 6: Showing the places to everyone, and flight changes

**Files:**
- Modify: `src/app/(site)/bookings/[id]/page.tsx` and `actions.ts` (places, delivery row, KLIA meeting instructions, flight form), `src/app/host/bookings/[id]/page.tsx`, `src/app/host/bookings/page.tsx` (a short place marker in the list, if the list shows a row per booking), `src/app/admin/bookings/[id]/page.tsx`, `src/lib/email/templates.ts`, `src/lib/i18n/ms.ts`, `en.ts`, `src/lib/types.ts`
- Create: `src/lib/flights.ts`
- Test: `tests/unit/flights.test.ts`, `tests/unit/email-templates.test.ts` or the existing templates test file (extend)

**Interfaces:**
- Renter's booking page: a "Pickup and return" block naming each place (`placeLabel`), the address for `address` legs, the flight details, and the delivery fees in the price rows. The KLIA meeting-point instructions for the chosen terminal(s) are shown where pickup instructions are today, under the same `pickupOpen` rule.
- `updateFlight(bookingId: string, user, input: { flightNumber: string; flightArrivesAt: string; returnFlightNumber?: string }): Promise<'updated' | 'too_late' | 'not_klia' | 'not_allowed' | FlightIssue>` in `src/lib/flights.ts`: only the booking's renter, only a confirmed or pending booking with a KLIA pickup, only until 2 hours before pickup; same checks as `tripIssue`; audits `booking.flight_changed` (flight numbers and times only); queues `host_flight_changed` to the host (dedupe key with the update time) and, for a business car, `admin` instead.
- Host booking page: a "Pickup and return" block from the `host_bookings` columns: place, distance, fee per direction, the address once confirmed, flight details.
- Admin booking page: the same block, always with the address.
- Emails: `priceRows` gains the delivery row when non-zero. `payment_confirmed`, `ready_for_pickup`, `host_booking_paid`, `admin_booking_paid` and `host_request_received` gain a places block (`host_request_received` gives the place kind and distance, never the address). `ready_for_pickup` includes the KLIA meeting instructions for a KLIA pickup. New template `host_flight_changed` (both languages): reference, new flight number and arrival time.

- [ ] **Step 1: Write the failing tests:** `updateFlight` refuses another user, refuses 1 h 59 min before pickup, refuses a host pickup, and queues one email with the new values; `renderEmail('host_request_received', …)` for an address pickup contains the distance and not the address; `payment_confirmed` for a booking with delivery fees lists them.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `pnpm test`, `pnpm typecheck`, `pnpm lint`.** All pass.
- [ ] **Step 5: Commit.**

### Task 7: Delivery fees in cancellations and refunds

**Files:**
- Create: `supabase/migrations/20261206000300_delivery_refunds.sql`
- Modify: `src/lib/cancellation-rules.ts` (`cancellationOutcome`), `src/lib/cancellation.ts` (`CANCEL_COLUMNS`, `previewCancellation`, `refundLines`, `settleCancellation`), `src/lib/refunds.ts` (`refundable`), `src/lib/host/ledger.ts` (deduction), `src/lib/admin/labels.ts` and the admin refund form (label "Sewa dan penghantaran / Rental and delivery" when the booking has delivery fees), renter-facing cancel preview copy
- Test: `tests/unit/cancellation-rules.test.ts`, `tests/unit/cancellation.test.ts`, `tests/unit/refunds.test.ts`, `tests/unit/host-ledger.test.ts` (extend each), `tests/db/trip-booking.test.ts` (extend)

**Interfaces:**
- `cancellationOutcome` input gains `deliverySen: number`; `CancellationOutcome` gains `deliveryRefundSen` (always `deliverySen`). Nothing else in the outcome changes; `hostEarningSen` never includes delivery. A stored outcome without `deliveryRefundSen` is read as 0.
- `refundable(booking, refunds, deposits)`: the booking pick gains `pickup_fee_sen` and `return_fee_sen`; the `rental` cap becomes `rental_total_sen + pickup_fee_sen + return_fee_sen` less rental refunds.
- `refundLines`: the rental line is `rentalRefundSen + deliveryRefundSen`, capped by the rental cap left.
- `request_booking_refund` is replaced in place (same arguments; newest definition in `20261204000300_refund_purposes.sql` or a later migration: find the newest) with the rental cap including the two fee columns. Nothing else in it changes.
- `refundDeductionSen` stays; a new `refundDeductionFor(input: { rentalSen: number; earlierRentalRefundsSen: number; refundSen: number; commissionPct: number }): number` deducts the part of the refund that falls within the rental less commission, and the rest in full. `deductRefundFromEarning` uses it.

- [ ] **Step 1: Write the failing tests:** Review Focus 3 as a `cancellationOutcome` case (rental 30 000, KLIA 5000 + address 2950, Moderate, 48 h before: rental refund 15 000, delivery refund 7950, host earning 15 000 less 10 %); a host cancellation refunds delivery too; `refundLines` merges rental and delivery into one rental-purpose line; `refundable` caps rental at rental + delivery; `refundDeductionFor` with rental 30 000, earlier 29 000, refund 3000, 10 %: 900 + 2000 = 2900; PGlite: `request_booking_refund` accepts a rental refund up to rental + delivery and refuses one sen more.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `pnpm test`, `pnpm typecheck`, `pnpm lint`.** All pass.
- [ ] **Step 5: Commit.**

### Task 8: The agreement names the places

**Files:**
- Create: `supabase/migrations/20261206000400_agreement_place_drafts.sql`
- Modify: `src/lib/agreements.ts` (`AGREEMENT_PLACEHOLDERS`, values, `detailsHash`), `src/lib/launch.ts` (`placesAgreementReady`), the book page and car page (offer KLIA and address only when ready), `src/app/admin/settings/page.tsx` (a warning in the Handover places section when not ready)
- Test: `tests/unit/agreements.test.ts` (or the existing agreement tests), `tests/db/agreement-drafts.test.ts` (extend)

**Interfaces:**
- New placeholders: `pickup_place`, `return_place` (the `placeLabel` in the agreement's language, with the address for an address leg and "KLIA Terminal 1" etc.) and `delivery_fees` (formatted RM, "RM0.00" when none). `detailsHash` includes both places and both fees.
- `placesAgreementReady(templates: { locale: string; body: string; status: string }[]): boolean`: the newest published template in each language contains all three placeholders.
- The drafts migration follows `20261204000600_agreement_money_drafts.sql`: one `insert … select` per language adding a new draft version that contains everything the newest published or draft template has (copy the newest version's body), plus a clause "Tempat pengambilan dan pemulangan / Pickup and return" naming `{{pickup_place}}`, `{{return_place}}` and `{{delivery_fees}}` and saying delivery fees are paid with the rental, go to the host, and are refunded in full on any cancellation; guarded by `having not coalesce(bool_or(body like '%{{pickup_place}}%'), false)` so it runs once. Nothing is published.

- [ ] **Step 1: Write the failing tests:** rendering a booking with a KLIA pickup fills `{{pickup_place}}` with "KLIA Terminal 1"; changing a fee changes `detailsHash`; `placesAgreementReady` is false when the English template lacks `{{delivery_fees}}`; PGlite: after the migrations each language has a draft containing the three placeholders, and running the insert again adds nothing.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `pnpm test`, `pnpm typecheck`, `pnpm lint`.** All pass.
- [ ] **Step 5: Commit.**

### Task 9: Foreign drivers and the international driving permit

**Files:**
- Create: `src/lib/countries.ts`, `supabase/migrations/20261206000500_foreign_drivers.sql`
- Modify: `src/lib/types.ts` (`Driver`, `DocumentRow`, `HostBookingDriver`), `src/lib/booking-state.ts` (`missingDocuments`), `src/lib/drivers.ts` (`statusAfterChange` includes the countries), `src/app/(site)/account/drivers/[driverId]/DriverForm.tsx`, `DocumentUpload.tsx`, `page.tsx`, `actions.ts`, `src/app/api/uploads/document/route.ts`, `src/app/admin/review/[driverId]/page.tsx`, `src/app/admin/review/actions.ts` (approval needs the permit unless waived; new `waivePermitAction`), `src/lib/admin/labels.ts`, `src/app/host/bookings/[id]/page.tsx` (licence country), `src/lib/i18n/ms.ts`, `en.ts`
- Test: `tests/unit/countries.test.ts`, `tests/db/drivers.test.ts` (extend), `tests/unit/` tests for the driver actions and the review action (extend the existing ones)

**Interfaces:**
- `src/lib/countries.ts`: `COUNTRY_CODES: readonly string[]` (ISO 3166-1 alpha-2, all assigned codes), `ASEAN_LICENCE_COUNTRIES = ['BN','KH','ID','LA','MY','MM','PH','SG','TH','VN'] as const`, `countryName(code: string, locale: 'ms' | 'en'): string` (via `Intl.DisplayNames`, falling back to the code), `permitRequired(licenceCountry: string | null): boolean` (true only for a known code outside the list).
- Migration: `drivers` gains `nationality text check (nationality ~ '^[A-Z]{2}$')`, `licence_country text check (licence_country ~ '^[A-Z]{2}$')`, `permit_waived_at timestamptz`, `permit_waived_by uuid references auth.users (id) on delete set null`, `permit_waived_reason text`; `documents` gains `variant text not null default 'main' check (variant in ('main','permit'))` and a separate named check `documents_permit_is_licence check (variant = 'main' or kind = 'licence')`; backfill `update public.drivers set nationality = 'MY', licence_country = 'MY' where id_type = 'mykad' and nationality is null and licence_country is null`; `host_booking_drivers` (newest: `20261203000600_account_drivers.sql:115`, check for a later one) gains `licence_country` at the end.
- A document slot is `'identity' | 'licence' | 'permit'`; the upload route accepts `kind=permit` and stores `kind = 'licence', variant = 'permit'`; superseding works per (kind, variant). `missingDocuments(driver, documents)` includes `'permit'` when `permitRequired(driver.licence_country)` and `permit_waived_at` is null.
- The driver form has two country selects (sorted by name in the page's language, Malaysia first) and, when the licence country needs it, a third upload "International driving permit". Submitting needs both countries.
- Admin review shows both countries, the permit document, "Permit needed" or "Not needed (ASEAN licence)", and a "Waive the permit" form with a required reason (`waivePermitAction(driverId, reason, seen)`: admin only, `seen` guard on `updated_at`, audit `driver.permit_waived` with the reason). Approval is refused while a needed permit is missing and not waived.

- [ ] **Step 1: Write the failing tests:** `permitRequired('GB')` true, `('SG')` false, `('MY')` false, `(null)` false, `('XX')` false; `countryName('JP','ms')` is not `'JP'`; PGlite: the backfill sets MY/MY only for MyKad drivers, a `permit` variant on an `identity` document is refused, `host_booking_drivers` has `licence_country`; actions: a Malaysian with a GB licence cannot be approved without a permit, can be after a waiver; submitting without a licence country is refused; changing the licence country of an approved driver returns them to draft.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `pnpm test`, `pnpm typecheck`, `pnpm lint`.** All pass.
- [ ] **Step 5: Commit.**

### Task 10: The journey end to end, and the release notes

**Files:**
- Create: `tests/e2e/places.spec.ts`
- Modify: `README.md` (stage 3 deploy section, Google Maps set-up, the owner's to-do list), `tests/e2e/helpers.ts` if helpers are needed
- Test: the new browser test, through `pnpm test:local`

**Interfaces:**
- `places.spec.ts`, with `MAPS_FAKE=1` from the local stack:
  1. An admin fills the four KLIA instruction settings; a host's listed car gets KLIA on (RM50) and delivery on (RM10 + RM1.50/km, 30 km) through the host car form; the published agreement templates are replaced by the new drafts for the test (publish them through the admin page or the service client, as other tests set up agreements).
  2. A renter opens the car, picks KLIA T1 pickup with a flight and an address return through the address search (a fake Bangi place), and sees the delivery row and the total on the book page.
  3. The booking is created with `book_vehicle` and paid with `record_payment_success` the way `money.spec.ts` does, since checkout providers are not called locally; the renter's booking page, the host's booking page and the admin's booking page show both places, and the host sees the address.
  4. The renter adds a driver who is Malaysian with a GB licence; the upload offers the permit; the admin cannot approve before the permit is uploaded and can after.
  5. Picking the fake Singapore place shows the not-in-Malaysia message.
- README: a section "Deploying the places release (stage 3), in this order": apply the five migrations through the connector; deploy the image straight after; set `GOOGLE_MAPS_API_KEY` in Coolify (Places API (New), Geocoding API and Routes API enabled, the key restricted to those three APIs and to the server's IP) or leave address delivery off; fill the KLIA instructions; review and publish the new agreement drafts before any car turns KLIA or delivery on; check the scheduled task as before. Plus what changes for the business's own bookings (nothing until a car turns an option on; the renter picks FPX or card once Stripe is configured in the same mode).

- [ ] **Step 1: Write the browser test.**
- [ ] **Step 2: Run `pnpm build`, then `rm -rf .next`, then `pnpm test:local`, and see it fail only where the feature is missing; fix the gaps in the code of earlier tasks if any appear.**
- [ ] **Step 3: Write the README sections.**
- [ ] **Step 4: Run the full `pnpm test:local`.** Everything passes (Stripe checkout and sign-up skip locally as before).
- [ ] **Step 5: Commit.**
