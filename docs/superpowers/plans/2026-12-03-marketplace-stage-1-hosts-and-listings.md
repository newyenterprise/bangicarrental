# Marketplace Stage 1: Hosts and Listings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Approved Bangi residents can apply as hosts, list cars, and hand them over; renters book a specific car and are checked once per account; the business's own car keeps taking bookings throughout.

**Architecture:** Grow the existing tables. `vehicle_models` becomes car types with price limits, `vehicles` becomes host-owned listings, and a renter books one vehicle. Drivers and their documents move from the booking to the account, linked to bookings through `booking_drivers`. Hosts read their data only through SQL views that expose safe columns, using the signed-in user's own database client.

**Tech Stack:** Next.js 16.4.6 (App Router, server actions), React 19, Supabase (Postgres, Auth, Storage), zod, Tailwind 4, vitest with PGlite, Playwright, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-03-community-marketplace-design.md` (stage 1 of 5).

## Global Constraints

- Read the relevant guide in `node_modules/next/dist/docs/` before writing any Next.js code (`AGENTS.md`).
- Work on a branch named `marketplace-stage-1`.
- Every screen string and email exists in Malay and English (`src/lib/i18n/ms.ts`, `en.ts`, or the `L('ms', 'en')` pattern used in admin pages).
- Times are Asia/Kuala_Lumpur (`src/lib/time.ts`). Money is integer sen (`src/lib/money.ts`).
- Writes use `createServiceClient()` after an explicit permission check. Every action calls `audit()`.
- Migrations are new files in `supabase/migrations/` and are additive. Never edit an existing migration file. Keep old columns that are no longer read.
- New SQL functions are executable by `service_role` only, as in the grants at the end of `20261120000200_functions.sql`.
- Host pages and host actions must never select from `documents`, `host_documents` of other hosts, or `drivers.id_number`. Host reads go through the views `host_bookings` and `host_booking_drivers` using `createUserClient()`.
- Uploads are checked with `sniffFile()` and limited to `MAX_UPLOAD_BYTES`.
- Commands: `pnpm test` (unit and database), `pnpm typecheck`, `pnpm lint`, `pnpm test:e2e` (needs `.env.local` with Supabase keys).
- Commit messages follow the repository's style: one plain sentence, for example "Add host applications with a Bangi postcode check".

## Task order

Each database task is followed by the task that moves the site onto it, so the site works after every task: booking per car (Tasks 4 and 6), account drivers (Tasks 7 and 8).

## Deferred to later stages

These parts of the spec are not built here: fees, commission, ledger and payouts, deposit paid online, cancellation presets, request-first booking, automatic cancelling at the verification deadline, host cancellation penalties (stage 2); KLIA and address delivery, map points, nationality and permit checks (stage 3); monthly rentals (stage 4); reviews and claims (stage 5).

## Review Focus

1. A host books their own car: the quote is refused with `OWN_VEHICLE`. (Task 4)
2. A reused, approved driver whose licence expires before the rental ends: the booking is not ready for pickup and the renter is told which driver to fix. (Task 8)
3. A renter edits an approved driver who is on two upcoming bookings: the approval is withdrawn and both bookings stop being ready. (Task 8)
4. An admin tightens a car type's price limits below a listed car's rate: the save is refused and names the cars affected. (Task 9)
5. A payment arrives after the car was paused or the host suspended: the booking is still confirmed, and the admin is alerted. (Task 4)

## File Structure

New files:

| File | Responsibility |
|---|---|
| `supabase/migrations/20261203000100_remove_manual_bookings.sql` | Drop `create_manual_booking` |
| `supabase/migrations/20261203000200_hosts.sql` | `hosts`, `host_documents`, host settings, buckets, business host |
| `supabase/migrations/20261203000300_listings.sql` | Car type limits, listing columns, `vehicle_photos`, `bookings.host_id`, views, access rules |
| `supabase/migrations/20261203000400_vehicle_booking.sql` | `quote_vehicle`, `vehicle_is_available`, `create_vehicle_hold`, updated `record_payment_success` |
| `supabase/migrations/20261203000500_drop_model_booking.sql` | Drop the per-model quote and hold functions once the site no longer calls them |
| `supabase/migrations/20261203000600_account_drivers.sql` | Account-level drivers, `booking_drivers`, `host_booking_drivers` |
| `supabase/migrations/20261203000700_handover_steps.sql` | Handover confirmation, problem flag, refused handover |
| `tests/db/hosts.test.ts`, `tests/db/listings.test.ts`, `tests/db/drivers.test.ts` | Database rules for the new tables |
| `src/lib/host/rules.ts` | Pure rules: postcode, car age, price limits, listing completeness |
| `src/lib/host/auth.ts` | `getHost`, `requireHost`, `assertHost`, `assertHostVehicle` |
| `src/lib/host/data.ts` | Host reads through the views |
| `src/lib/handover.ts` | Shared pickup and return logic for admins and hosts |
| `src/lib/drivers.ts` | Account driver reads, ownership checks, edit rules |
| `src/app/host/**` | Host area: apply, cars, calendar, bookings, settings |
| `src/app/admin/hosts/**`, `src/app/admin/listings/**` | Admin queues |
| `src/app/(site)/cars/[id]/page.tsx` | Public car page |
| `src/app/(site)/account/drivers/**` | Renter's drivers |
| `src/app/api/host/documents/route.ts`, `src/app/api/host/vehicle-photos/route.ts`, `src/app/api/handover-photos/route.ts` | Uploads |
| `tests/unit/host-rules.test.ts`, `tests/e2e/host.spec.ts` | Tests |

Modified: `src/lib/types.ts`, `catalogue.ts`, `booking-state.ts`, `retention.ts`, `agreements.ts`, `storage.ts`, `settings.ts`, `auth.ts`, `email/outbox.ts`, `email/templates.ts`, `admin/data.ts`, the admin calendar, fleet, review, booking and settings pages, the site home, `/book`, `/bookings/[id]`, `tests/db/rules.test.ts`, `tests/unit/core.test.ts`, `tests/e2e/public.spec.ts`, `tests/e2e/journey.spec.ts`, `README.md`.

---

### Task 1: Remove bookings added by hand and cash payments

**Files:**
- Create: `supabase/migrations/20261203000100_remove_manual_bookings.sql`
- Modify: `src/app/admin/calendar/actions.ts` (remove `createManualBookingAction`), `src/app/admin/calendar/page.tsx` (remove its form)
- Modify: `src/app/admin/bookings/[id]/actions.ts` (remove `offlinePaymentAction`), `src/app/admin/bookings/[id]/page.tsx` (remove its form)
- Test: `tests/db/rules.test.ts`

**Interfaces:**
- Produces: nothing new. `bookings.source = 'manual'` and `payments.provider = 'manual'` stay valid values so past records still load.

- [ ] **Step 1: Replace the test "creates a manual booking only when the unit is free"**

```ts
it('no longer offers bookings added by hand', async () => {
  const { rows } = await db.query("select 1 from pg_proc where proname = 'create_manual_booking'");
  expect(rows).toHaveLength(0);
});
```

- [ ] **Step 2: Run `pnpm test tests/db` and confirm this test fails**
- [ ] **Step 3: Write the migration: `drop function if exists public.create_manual_booking` (use the full argument list from `20261120000200_functions.sql:374`)**
- [ ] **Step 4: Remove the two actions and their forms; blocked dates stay**
- [ ] **Step 5: Run `pnpm test && pnpm typecheck && pnpm lint`; all pass**
- [ ] **Step 6: Commit: "Remove bookings added by hand and cash payment recording"**

---

### Task 2: Hosts in the database

**Files:**
- Create: `supabase/migrations/20261203000200_hosts.sql`
- Create: `tests/db/hosts.test.ts`
- Modify: `tests/db/harness.ts` (add `createHost`)

**Interfaces:**
- Produces, tables:
  - `hosts(id uuid pk, user_id uuid unique null → auth.users, is_business boolean, legal_name, id_number, display_name, phone, address, postcode, bank_name, bank_account_name, bank_account_no, commission_pct numeric(5,2) null, status in ('applied','approved','rejected','suspended'), decision_note, terms_version int, terms_accepted_at, decided_at, decided_by, created_at, updated_at)`. Check: `is_business = (user_id is null)`. At most one business row.
  - `host_documents(id, host_id → hosts, vehicle_id uuid null, kind in ('mykad','address_proof','grant','road_tax','insurance'), storage_path unique, mime_type, size_bytes, status in ('active','superseded','deleted'), uploaded_by, created_at, deleted_at)`.
  - `app_settings` gains `community_bookings_enabled boolean default false`, `host_postcodes text[] default '{43000,43650}'`, `host_terms_version int default 1`, `host_terms_ms text default ''`, `host_terms_en text default ''`, `max_vehicle_age_years int default 10`.
- Produces, functions: `my_host_id() returns uuid` (the caller's host row in any status) and `current_host_id() returns uuid` (only when approved). Both `stable security definer`, executable by `authenticated` and `service_role`.
- Produces, data: one business host, `status = 'approved'`, `commission_pct = 0`, `display_name` and `legal_name` copied from `app_settings`.
- Produces, buckets: `host-documents` (private, 10 MB, images and PDF) and `listing-photos` (public, 5 MB, JPEG, PNG, WebP).
- Produces, test helper: `createHost(db, userId, status = 'approved'): Promise<string>` returning the host id.

- [ ] **Step 1: Write the failing tests**

```ts
describe('hosts', () => {
  it('seeds one approved business host with no user and 0% commission', async () => {
    const { rows } = await db.query('select is_business, user_id, status, commission_pct::float as pct from hosts');
    expect(rows).toEqual([{ is_business: true, user_id: null, status: 'approved', pct: 0 }]);
  });
  it('refuses a second business host and a host with neither user nor business flag', async () => {
    await expect(db.query("insert into hosts (is_business) values (true)")).rejects.toThrow();
    await expect(db.query("insert into hosts (is_business) values (false)")).rejects.toThrow();
  });
  it('starts with the two Bangi postcodes and community bookings off', async () => {
    const s = await one<{ host_postcodes: string[]; community_bookings_enabled: boolean }>('select host_postcodes, community_bookings_enabled from app_settings');
    expect(s).toEqual({ host_postcodes: ['43000', '43650'], community_bookings_enabled: false });
  });
  it('lets a host read only their own host row and documents', async () => {
    // hostA and hostB each have a host row and one host_documents row
    const seen = await asUser(db, userA, () => db.query('select id from hosts'));
    expect(seen.rows.map((r) => r.id)).toEqual([hostA]);
    const docs = await asUser(db, userA, () => db.query('select host_id from host_documents'));
    expect(docs.rows.every((r) => r.host_id === hostA)).toBe(true);
    const visitor = await asUser(db, null, () => db.query('select 1 from hosts').catch(() => ({ rows: [] })));
    expect(visitor.rows).toHaveLength(0);
  });
  it('current_host_id is null until the host is approved', async () => {
    // userC has an 'applied' host row
    const r = await asUser(db, userC, () => db.query('select public.current_host_id() as c, public.my_host_id() as m'));
    expect(r.rows[0].c).toBeNull();
    expect(r.rows[0].m).toBe(hostC);
  });
});
```

- [ ] **Step 2: Run `pnpm test tests/db/hosts.test.ts`; confirm failure**
- [ ] **Step 3: Write the migration.** Enable row level security on both tables; grant `select` to `authenticated`; policies: `user_id = auth.uid() or is_admin()` on `hosts`, `host_id = my_host_id() or is_admin()` on `host_documents`.
- [ ] **Step 4: Add `createHost` to the harness; run the tests; all pass, and `tests/db/rules.test.ts` still passes**
- [ ] **Step 5: Commit: "Add hosts, host documents and host settings to the database"**

---

### Task 3: Listings in the database

**Files:**
- Create: `supabase/migrations/20261203000300_listings.sql`
- Create: `tests/db/listings.test.ts`

**Interfaces:**
- Consumes: `hosts`, `my_host_id()`, `createHost` (Task 2).
- Produces, columns:
  - `vehicle_models`: `min_daily_rate_sen int null`, `max_daily_rate_sen int null`, `max_deposit_sen int null` (null means no limit).
  - `vehicles`: `host_id uuid not null → hosts`, `daily_rate_sen int default 0`, `deposit_sen int default 0`, `prep_buffer_minutes int default 120` (0 to 2880), `description_ms`, `description_en`, `area`, `address`, `postcode`, `pickup_instructions_ms`, `pickup_instructions_en` (text, default `''`), `listing_status in ('draft','pending_review','listed','paused','rejected','suspended') default 'draft'`, `review_note text`, `road_tax_expiry date`, `insurance_expiry date`, `updated_at`.
  - `bookings.host_id uuid not null → hosts`.
  - `host_documents.vehicle_id` gains its foreign key to `vehicles`.
- Produces, table: `vehicle_photos(id, vehicle_id → vehicles on delete cascade, storage_path unique, sort_order int default 0, created_at)`.
- Produces, backfill: every vehicle and booking gets the business host. Each vehicle copies `daily_rate_sen`, `deposit_sen` and `prep_buffer_minutes` from its model, `area` from `app_settings.pickup_area`, both pickup instruction texts from `app_settings`, and `listing_status = 'listed'` when `active`, else `'paused'`.
- Produces, views (owned by the migration role, `select` granted as shown):
  - `public_vehicles` to `anon, authenticated`: `id, model_id, model_name, model_slug, seats, transmission, model_year, colour, description_ms, description_en, area, daily_rate_sen, deposit_sen, host_first_name` (`split_part(display_name, ' ', 1)`), `cover_photo_path`, `sort_order`. Rows: `listing_status = 'listed'`, host `approved`, model status not `'hidden'`.
  - `host_bookings` to `authenticated`: `id, reference, vehicle_id, starts_at, ends_at, status, payment_status, rental_status, days, rental_total_sen, deposit_sen, customer_name, customer_phone` (null unless `status = 'confirmed'`). Rows: `host_id = current_host_id()`.
- Produces, access rules: `vehicles`, `occupancy`, `handovers`, `handover_photos` and `vehicle_photos` are readable by an admin or by the host who owns the vehicle (`host_id = my_host_id()`). Hosts get no policy on `bookings`.

- [ ] **Step 1: Write the failing tests**

```ts
describe('listings', () => {
  it('moves the Serena unit to the business host with the model price and listed status', async () => {
    const v = await one('select h.is_business, v.daily_rate_sen, v.deposit_sen, v.prep_buffer_minutes, v.listing_status, v.area from vehicles v join hosts h on h.id = v.host_id');
    expect(v).toEqual({ is_business: true, daily_rate_sen: 35000, deposit_sen: 50000, prep_buffer_minutes: 120, listing_status: 'listed', area: 'Bangi' });
  });
  it('shows visitors only listed cars of approved hosts, without registration or address', async () => {
    // draftCar (draft), suspendedHostCar (listed, host suspended), listedCar (listed, host approved)
    const r = await asUser(db, null, () => db.query('select * from public_vehicles'));
    expect(r.rows.map((x) => x.id).sort()).toEqual([listedCar, serenaUnit].sort());
    expect(Object.keys(r.rows[0])).not.toEqual(expect.arrayContaining(['registration_no', 'address', 'postcode', 'host_id']));
    await expect(asUser(db, null, () => db.query('select 1 from vehicles'))).rejects.toThrow(/permission denied/);
  });
  it('lets a host read their own vehicles and nobody else\'s', async () => {
    const r = await asUser(db, userA, () => db.query('select id from vehicles'));
    expect(r.rows.map((x) => x.id)).toEqual([listedCar]);
  });
  it('gives a host their bookings through host_bookings, with the phone only once confirmed', async () => {
    // pendingBooking and confirmedBooking on listedCar; otherBooking on the Serena
    const r = await asUser(db, userA, () => db.query('select id, customer_phone from host_bookings order by status'));
    expect(r.rows).toEqual([{ id: confirmedBooking, customer_phone: '0123456789' }, { id: pendingBooking, customer_phone: null }]);
    const direct = await asUser(db, userA, () => db.query('select id from bookings'));
    expect(direct.rows).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run `pnpm test tests/db/listings.test.ts`; confirm failure**
- [ ] **Step 3: Write the migration**
- [ ] **Step 4: Run `pnpm test tests/db`; all pass**
- [ ] **Step 5: Commit: "Turn vehicles into host-owned listings with public and host views"**

---

### Task 4: Booking a specific car

**Files:**
- Create: `supabase/migrations/20261203000400_vehicle_booking.sql`
- Modify: `tests/db/rules.test.ts` (helper `hold` and every caller), `tests/db/listings.test.ts`

**Interfaces:**
- Consumes: listing columns and `hosts` (Tasks 2 and 3).
- Produces:
  - `quote_vehicle(p_vehicle_id uuid, p_starts_at timestamptz, p_ends_at timestamptz, p_renter_id uuid default null) returns jsonb`. Same keys as today's quote plus `vehicle_id` and `host_id`; price, deposit and buffer come from the vehicle.
  - `vehicle_is_available(p_vehicle_id uuid, p_starts_at timestamptz, p_ends_at timestamptz) returns boolean`.
  - `create_vehicle_hold(p_vehicle_id uuid, p_starts_at timestamptz, p_ends_at timestamptz, p_name text, p_email text, p_phone text, p_locale text, p_renter_id uuid, p_cancellation_terms text default '') returns jsonb`. Same result shape as `create_booking_hold`. Sets `bookings.renter_id` and `bookings.host_id`.
  - `record_payment_success` keeps its signature. It takes the buffer from the vehicle and also queues `host_booking_paid` to `'host'`.
  - `quote_rental`, `model_is_available` and `create_booking_hold` stay for now, because the site still calls them. Task 6 drops them.
- Error codes raised by `quote_vehicle`, checked in this order: `VEHICLE_NOT_BOOKABLE` (vehicle missing, not `listed`, host not `approved`, model `hidden`, or rate 0), `COMMUNITY_CLOSED` (host is not the business and `community_bookings_enabled` is false), `OWN_VEHICLE` (`p_renter_id` is the host's user), `INVALID_PERIOD`, `LEAD_TIME`, `TOO_LONG`, `DOCS_EXPIRE` (the return date in Kuala Lumpur is after a non-null `road_tax_expiry` or `insurance_expiry`).

- [ ] **Step 1: Change the helper in `rules.test.ts` and write the new tests**

```ts
async function hold(vehicle: string, start: string, end: string, email = 'aina@example.test', renter: string | null = null) {
  const { rows } = await db.query<{ r: HoldResult }>(
    'select public.create_vehicle_hold($1,$2,$3,$4,$5,$6,$7,$8) as r',
    [vehicle, start, end, 'Aina Test', email, '0123456789', 'ms', renter],
  );
  return rows[0].r;
}
```

```ts
it('prices from the car, not the car type', async () => {
  await db.query('update vehicles set daily_rate_sen = 12000, deposit_sen = 20000 where id = $1', [listedCar]);
  const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(5)])).q;
  expect(q).toMatchObject({ days: 2, daily_rate_sen: 12000, rental_total_sen: 24000, deposit_sen: 20000, vehicle_id: listedCar });
});
it('keeps community cars closed until the setting is on, but not the business car', async () => {
  await db.query('update app_settings set community_bookings_enabled = false');
  await expect(hold(listedCar, at(3), at(4))).rejects.toThrow(/COMMUNITY_CLOSED/);
  await expect(hold(serenaUnit, at(3), at(4))).resolves.toBeTruthy();
});
it('refuses a host booking their own car', async () => {
  await expect(db.query('select public.quote_vehicle($1,$2,$3,$4)', [listedCar, at(3), at(4), userA])).rejects.toThrow(/OWN_VEHICLE/);
});
it('refuses dates that end after the road tax or insurance expires', async () => {
  await db.query("update vehicles set insurance_expiry = '2031-01-05' where id = $1", [listedCar]);
  await expect(hold(listedCar, at(4), at(6))).rejects.toThrow(/DOCS_EXPIRE/);
  await expect(hold(listedCar, at(4), at(5))).resolves.toBeTruthy();
});
it('refuses a draft, paused or suspended car and a car whose host is suspended', async () => {
  for (const s of ['draft', 'pending_review', 'paused', 'rejected', 'suspended']) {
    await db.query('update vehicles set listing_status = $2 where id = $1', [listedCar, s]);
    await expect(hold(listedCar, at(8), at(9))).rejects.toThrow(/VEHICLE_NOT_BOOKABLE/);
  }
  await db.query("update vehicles set listing_status = 'listed' where id = $1", [listedCar]);
});
it('still confirms a payment that arrives after the car was paused, and alerts the admin', async () => {
  const h = await hold(listedCar, at(12), at(13));
  await db.query("update vehicles set listing_status = 'paused' where id = $1", [listedCar]);
  const r = await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4,$5,$6,$7) as r', paidArgs(h));
  expect(r.r).toBe('paid');
  const mail = await db.query("select template from email_outbox where booking_id = $1 and template = 'admin_booking_on_unlisted_car'", [h.booking_id]);
  expect(mail.rows).toHaveLength(1);
});
```

`paidArgs` already exists in spirit in the payments tests; reuse the argument list those tests pass to `record_payment_success`.

- [ ] **Step 2: Run `pnpm test tests/db`; the tests fail because `create_vehicle_hold` and `quote_vehicle` do not exist**
- [ ] **Step 3: Write the migration.** `create_vehicle_hold` no longer loops over units: one insert, and an `exclusion_violation` becomes `UNAVAILABLE`. In `record_payment_success`, after confirming, queue `admin_booking_on_unlisted_car` when the vehicle is not `listed` or its host is not `approved`.
- [ ] **Step 4: Update the remaining `rules.test.ts` tests to pass `unit` (the Serena vehicle id) where they passed `serena`; the "refuses a preview model" test becomes "refuses a car type with no cars" by asserting `public_vehicles` has no Vellfire row**
- [ ] **Step 5: Run `pnpm test tests/db`; all pass**
- [ ] **Step 6: Commit: "Quote, hold and confirm bookings per car"**

---

### Task 5: Host rules and host permission helpers

**Files:**
- Create: `src/lib/host/rules.ts`, `src/lib/host/auth.ts`, `src/lib/host/data.ts`
- Modify: `src/lib/types.ts`, `src/lib/storage.ts` (`BUCKETS.hostDocuments = 'host-documents'`, `BUCKETS.listingPhotos = 'listing-photos'`)
- Test: `tests/unit/host-rules.test.ts`

**Interfaces:**
- Produces, types in `src/lib/types.ts`: `HostStatus`, `ListingStatus`, `Host`, `VehiclePhoto`, `PublicVehicle` (the `public_vehicles` columns), `HostBooking`, `HostBookingDriver`; `Vehicle` gains the listing columns; `VehicleModel` gains the three limits; `Settings` gains the six host settings; `Quote` gains `vehicle_id` and `host_id`; `Driver` gains `owner_id` and `is_self`.
- Produces, `src/lib/host/rules.ts`:
  - `normalisePostcode(input: string): string` (digits only)
  - `postcodeAllowed(input: string, allowed: string[]): boolean`
  - `vehicleAgeOk(modelYear: number | null, maxAgeYears: number, today: Date): boolean` (age = current Kuala Lumpur year minus model year; must be under the maximum)
  - `rateIssues(v: { daily_rate_sen: number; deposit_sen: number }, limits: Pick<VehicleModel, 'min_daily_rate_sen' | 'max_daily_rate_sen' | 'max_deposit_sen'>): ('rate_low' | 'rate_high' | 'deposit_high')[]`
  - `listingMissing(v: Vehicle, photos: number, docs: Set<string>): string[]` returning any of `'registration' | 'year' | 'rate' | 'area' | 'address' | 'photos' | 'grant' | 'road_tax' | 'insurance' | 'road_tax_expiry' | 'insurance_expiry'`. Photos need at least 3.
  - `needsReview(before: Vehicle, after: Partial<Vehicle>): boolean`: true when `registration_no`, `model_id`, `model_year`, `road_tax_expiry` or `insurance_expiry` changes.
- Produces, `src/lib/host/auth.ts`:
  - `getHost(): Promise<{ user: SessionUser; host: Host } | null>` (any status)
  - `requireHost(next = '/host'): Promise<{ user: SessionUser; host: Host }>`: redirects to sign-in, or to `/host/apply` unless `approved`
  - `assertHost(): Promise<{ user: SessionUser; host: Host }>`: throws `FORBIDDEN` unless approved
  - `assertHostVehicle(vehicleId: string): Promise<{ user: SessionUser; host: Host; vehicle: Vehicle }>`: throws unless the vehicle's `host_id` is the caller's
- Produces, `src/lib/host/data.ts` (all through `createUserClient()`): `listHostVehicles(): Promise<Vehicle[]>`, `listHostBookings(): Promise<HostBooking[]>`, `getHostBooking(id: string): Promise<{ booking: HostBooking; drivers: HostBookingDriver[] } | null>`.

- [ ] **Step 1: Write the failing tests**

```ts
it('accepts Bangi postcodes however they are typed', () => {
  expect(postcodeAllowed(' 43000 ', ['43000', '43650'])).toBe(true);
  expect(postcodeAllowed('43-650', ['43000', '43650'])).toBe(true);
  expect(postcodeAllowed('50000', ['43000', '43650'])).toBe(false);
  expect(postcodeAllowed('', ['43000'])).toBe(false);
});
it('accepts cars under 10 years old', () => {
  const today = new Date('2026-12-03T04:00:00Z');
  expect(vehicleAgeOk(2017, 10, today)).toBe(true);
  expect(vehicleAgeOk(2016, 10, today)).toBe(false);
  expect(vehicleAgeOk(null, 10, today)).toBe(false);
});
it('checks price against the car type limits, and treats null as no limit', () => {
  const limits = { min_daily_rate_sen: 8000, max_daily_rate_sen: 20000, max_deposit_sen: 50000 };
  expect(rateIssues({ daily_rate_sen: 7000, deposit_sen: 60000 }, limits)).toEqual(['rate_low', 'deposit_high']);
  expect(rateIssues({ daily_rate_sen: 25000, deposit_sen: 0 }, limits)).toEqual(['rate_high']);
  expect(rateIssues({ daily_rate_sen: 1, deposit_sen: 999999 }, { min_daily_rate_sen: null, max_daily_rate_sen: null, max_deposit_sen: null })).toEqual([]);
});
it('lists what a car still needs before review', () => {
  expect(listingMissing(emptyVehicle, 0, new Set())).toEqual(['registration', 'year', 'rate', 'area', 'address', 'photos', 'grant', 'road_tax', 'insurance', 'road_tax_expiry', 'insurance_expiry']);
  expect(listingMissing(completeVehicle, 3, new Set(['grant', 'road_tax', 'insurance']))).toEqual([]);
});
it('sends a listed car back to review only for identity and document changes', () => {
  expect(needsReview(completeVehicle, { daily_rate_sen: 9000 })).toBe(false);
  expect(needsReview(completeVehicle, { registration_no: 'ABC 1' })).toBe(true);
});
```

- [ ] **Step 2: Run `pnpm test tests/unit/host-rules.test.ts`; confirm failure**
- [ ] **Step 3: Implement `rules.ts`, the types, the bucket names, `auth.ts` and `data.ts`**
- [ ] **Step 4: Run `pnpm test && pnpm typecheck`; all pass**
- [ ] **Step 5: Commit: "Add host rules, types and permission helpers"**

---

### Task 6: Public car pages and booking a car

**Files:**
- Create: `src/app/(site)/cars/[id]/page.tsx`
- Create: `supabase/migrations/20261203000500_drop_model_booking.sql` (drops `quote_rental`, `model_is_available`, `create_booking_hold`)
- Modify: `src/lib/catalogue.ts`, `src/app/(site)/page.tsx`, `src/components/DateSearch.tsx`
- Modify: `src/app/(site)/book/page.tsx`, `book/actions.ts`, `book/CheckoutForm.tsx`
- Modify: `src/app/sitemap.ts`
- Test: `tests/e2e/public.spec.ts`

**Interfaces:**
- Consumes: `public_vehicles`, `quote_vehicle`, `vehicle_is_available`, `create_vehicle_hold` (Tasks 3 and 4); `PublicVehicle`, `Quote` (Task 5).
- Produces, `src/lib/catalogue.ts`:
  - `type CarFilters = { modelId?: string; seats?: number; transmission?: 'automatic' | 'manual'; maxRateSen?: number }`
  - `listPublicCars(filters: CarFilters, period: Period | null): Promise<(PublicVehicle & { available: boolean | null })[]>` (`available` is null without dates)
  - `getPublicCar(id: string): Promise<{ car: PublicVehicle; photos: string[] } | null>` (public photo URLs)
  - `getQuote(vehicleId: string, period: Period, renterId: string | null): Promise<QuoteResult>`
  - `KNOWN_CODES` gains `VEHICLE_NOT_BOOKABLE`, `COMMUNITY_CLOSED`, `OWN_VEHICLE`, `DOCS_EXPIRE` and loses `MODEL_NOT_BOOKABLE`; each has a message in both languages.
  - `getPublicModels` stays, used for the filter and for "coming soon" car types that have no cars.
- Produces, routes: `/cars/[id]`, and `/book?car={vehicleId}&from=&to=` (the `model` parameter is no longer read).
- Produces: `startCheckout` reads `vehicle_id`, calls `create_vehicle_hold` with the signed-in user's id, and no longer sets `renter_id` afterwards.

- [ ] **Step 1: Update `tests/e2e/public.spec.ts`**
  - "only the Serena can be booked" becomes "the Serena is listed as a car with its host and area; Vellfire and Alphard show as coming soon"
  - the quote test opens `/cars/{id}` and reaches `/book?car=`
  - add "a car page never shows the registration number or street address"
  - add "community cars show as opening soon while community bookings are off" (create a listed community car with the service client)
- [ ] **Step 2: Run `pnpm test:e2e tests/e2e/public.spec.ts`; confirm failures**
- [ ] **Step 3: Rewrite the catalogue functions, the home page (car cards with filters) and the car page (photos, host first name, area, price, deposit, pickup rules from settings)**
- [ ] **Step 4: Switch `/book` and checkout to the vehicle, then add the migration that drops the three old functions and a database test that they are gone**
- [ ] **Step 5: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm test:e2e`; all pass**
- [ ] **Step 6: Commit: "List cars publicly and book a specific car"**

---

### Task 7: Drivers checked once per account, in the database

**Files:**
- Create: `supabase/migrations/20261203000600_account_drivers.sql`
- Create: `tests/db/drivers.test.ts`
- Modify: `tests/db/rules.test.ts` (row level security tests that read drivers and documents)

**Interfaces:**
- Produces, columns: `drivers.owner_id uuid → auth.users on delete cascade`, `drivers.is_self boolean default false` (one per owner). `drivers.booking_id`, `documents.booking_id` and `verification_decisions.booking_id` become nullable and are no longer written.
- Produces, table: `booking_drivers(booking_id → bookings on delete cascade, driver_id → drivers on delete restrict, is_primary boolean default false, created_at, primary key (booking_id, driver_id))`, one primary per booking.
- Produces, backfill: `owner_id` from the booking's `renter_id`; one `booking_drivers` row per existing driver; `is_self` on each owner's most recent primary driver.
- Produces, functions:
  - `booking_drivers_ready(p_booking_id uuid) returns boolean`: at least one linked driver, all `approved`, each `licence_expiry` on or after the booking's return date in Kuala Lumpur.
  - `link_self_driver(p_booking_id uuid) returns uuid`: links the renter's `is_self` driver as primary, creating a draft one from the booking's name and phone when none exists. Called by `record_payment_success` in place of today's driver insert. A driver it creates also gets `booking_id` set, so the existing booking pages keep working until Task 8 replaces them.
- Produces, view `host_booking_drivers` to `authenticated`: `booking_id, full_name, is_primary, verified` (`status = 'approved'`), `licence_last4` (`right(licence_number, 4)`). Rows: bookings where `host_id = current_host_id()`.
- Produces, access rules: `drivers`, `documents`, `verification_decisions` readable when `owner_id = auth.uid()` (through the driver) or admin; `booking_drivers` when `owns_booking(booking_id)` or admin.

- [ ] **Step 1: Write the failing tests**

```ts
describe('account drivers', () => {
  it('reuses the renter\'s own driver on a second paid booking', async () => {
    const a = await paid(await hold(unit, at(3), at(4), 'r@example.test', renter));
    const b = await paid(await hold(unit, at(6), at(7), 'r@example.test', renter));
    const rows = (await db.query('select driver_id from booking_drivers where booking_id in ($1,$2) and is_primary', [a, b])).rows;
    expect(rows[0].driver_id).toBe(rows[1].driver_id);
    expect((await db.query('select count(*)::int as n from drivers where owner_id = $1', [renter])).rows[0].n).toBe(1);
  });
  it('is ready only when every linked driver is approved with a licence covering the return date', async () => {
    const ready = async () => (await one<{ r: boolean }>('select public.booking_drivers_ready($1) as r', [bookingId])).r;
    expect(await ready()).toBe(false);
    await db.query("update drivers set status = 'approved', licence_expiry = '2031-01-03' where id = $1", [driverId]); // returns 4 Jan 2031
    expect(await ready()).toBe(false);
    await db.query("update drivers set licence_expiry = '2031-01-04' where id = $1", [driverId]);
    expect(await ready()).toBe(true);
  });
  it('shows a host the driver\'s name, verified mark and last four licence characters only', async () => {
    const r = await asUser(db, hostUser, () => db.query('select * from host_booking_drivers'));
    expect(r.rows).toEqual([{ booking_id: hostBooking, full_name: 'Aina Test', is_primary: true, verified: true, licence_last4: '4321' }]);
    const direct = await asUser(db, hostUser, () => db.query('select id from drivers'));
    expect(direct.rows).toHaveLength(0);
    const docs = await asUser(db, hostUser, () => db.query('select id from documents'));
    expect(docs.rows).toHaveLength(0);
  });
  it('shows a renter only their own drivers and documents', async () => {
    const r = await asUser(db, renter, () => db.query('select owner_id from drivers'));
    expect(r.rows.every((x) => x.owner_id === renter)).toBe(true);
  });
});
```

- [ ] **Step 2: Run `pnpm test tests/db/drivers.test.ts`; confirm failure**
- [ ] **Step 3: Write the migration**
- [ ] **Step 4: Update the row level security tests in `rules.test.ts` to create drivers with `owner_id` and a `booking_drivers` row; run `pnpm test tests/db`; all pass**
- [ ] **Step 5: Commit: "Move drivers and their documents from the booking to the account"**

---

### Task 8: Renters' drivers per account

**Files:**
- Create: `src/lib/drivers.ts`
- Create: `src/app/(site)/account/drivers/page.tsx`, `src/app/(site)/account/drivers/actions.ts`
- Move: everything in `src/app/(site)/bookings/[id]/drivers/[driverId]/` to `src/app/(site)/account/drivers/[driverId]/`; leave a `page.tsx` at the old path that redirects
- Modify: `src/app/(site)/bookings/[id]/page.tsx`, `actions.ts` (driver selection replaces `addDriver` and `removeDriver`)
- Modify: `src/app/api/uploads/document/route.ts`, `src/app/api/documents/[id]/route.ts`
- Modify: `src/lib/booking-state.ts`, `src/lib/renter/data.ts`, `src/lib/auth.ts` (`claimBookings`), `src/lib/agreements.ts`, `src/lib/admin/data.ts`, `src/lib/retention.ts`
- Modify: `src/app/admin/review/page.tsx`; create `src/app/admin/review/[driverId]/page.tsx` and `src/app/admin/review/actions.ts`; remove `decideDriverAction` and `deleteDocumentsAction` from `src/app/admin/bookings/[id]/actions.ts`
- Modify: `src/app/api/cron/tick/route.ts` (calls the new purge)
- Test: `tests/unit/core.test.ts`, `tests/e2e/journey.spec.ts`

**Interfaces:**
- Consumes: `booking_drivers`, `owner_id`, `is_self`, `link_self_driver` (Task 7).
- Produces, `src/lib/drivers.ts`:
  - `getOwnedDriver(driverId: string): Promise<{ user: SessionUser; driver: Driver } | null>` (replaces the one in `renter/data.ts`)
  - `listAccountDrivers(userId: string): Promise<Driver[]>`
  - `listBookingDrivers(bookingId: string): Promise<(Driver & { is_primary: boolean })[]>`
  - `driverEditable(driver: Driver, onActiveRental: boolean): boolean`: false while the driver is on a booking that is `picked_up`; otherwise true
  - `licenceCovers(driver: Pick<Driver, 'licence_expiry'>, endsAt: string): boolean`
- Produces, actions:
  - `createDriver(): Promise<void>` (a draft, non-self driver; redirects to its page)
  - `setBookingDrivers(bookingId: string, driverIds: string[]): Promise<void>`: 1 to 4 drivers, all owned by the caller, the self driver always included and primary; refused once the booking is `picked_up`
  - `saveDriver` keeps its form. Saving an `approved` driver sets it back to `draft`.
  - `decideDriverAction(_prev, form)` in `src/app/admin/review/actions.ts` takes `driver_id`, `decision`, `reason`. After an approval it calls `ensureAgreementCurrent` for each of that driver's confirmed, not-started bookings. Emails go to the owner's account email with no booking.
- Produces, `booking-state.ts`: `computeBookingState` takes the booking's linked drivers. `allApproved` also requires `licenceCovers` for every driver. New `NextAction` value `'licence'`, with `driverId` set, when an approved driver's licence ends before the return.
- Produces, `retention.ts`: `deleteDriverDocuments(driverId: string, actor: SessionUser | null, reason: string): Promise<number>` (also sets the driver to `draft`), and `purgeExpiredDocuments(): Promise<{ drivers: number; documents: number }>`. A driver is purged when the licence has expired, or when no booking linked to any driver of the same owner is `picked_up` or has `ends_at` within `document_retention_days`. A driver never linked to a booking is purged `document_retention_days` after `created_at`.
- Produces: `claimBookings` also sets `owner_id` on drivers of the bookings it claims. Document storage paths become `{owner_id}/{driver_id}/{kind}-{uuid}.{ext}`.

- [ ] **Step 1: Write the failing unit tests**

```ts
it('is not ready when an approved driver\'s licence ends before the return', () => {
  const s = computeBookingState({ booking: confirmed({ ends_at: '2031-01-04T02:00:00Z' }), drivers: [approved({ id: 'd1', licence_expiry: '2031-01-03' })], documents: docsFor('d1'), agreement: { status: 'signed' } });
  expect(s).toMatchObject({ next: 'licence', driverId: 'd1', readyForPickup: false, allApproved: false });
});
it('is ready with the same driver when the licence covers the return date', () => {
  const s = computeBookingState({ booking: confirmed({ ends_at: '2031-01-04T02:00:00Z' }), drivers: [approved({ id: 'd1', licence_expiry: '2031-01-04' })], documents: docsFor('d1'), agreement: { status: 'signed' } });
  expect(s).toMatchObject({ next: 'ready', readyForPickup: true });
});
it('lets a driver be edited unless they are on a rental in progress', () => {
  expect(driverEditable(approved({}), false)).toBe(true);
  expect(driverEditable(approved({}), true)).toBe(false);
});
```

- [ ] **Step 2: Run `pnpm test tests/unit`; confirm failure; implement `drivers.ts` and the `booking-state.ts` change; tests pass**
- [ ] **Step 3: Move the driver pages to the account, with a "back to booking" link when `?booking=` is present; build the drivers list; build driver selection on the booking page**
- [ ] **Step 4: Update the upload and download routes to the account-level ownership check**
- [ ] **Step 5: Rebuild admin review per driver.** The queue lists submitted drivers with the owner's email and their soonest upcoming booking. The booking page shows each linked driver's status and links to the review page.
- [ ] **Step 6: Rewrite retention and update the cron route**
- [ ] **Step 7: Update `tests/e2e/journey.spec.ts` to the new paths, then add to it:**
  - "a second booking reuses the approved driver and goes straight to signing"
  - "editing an approved driver who is on two upcoming bookings withdraws the approval, and neither booking is ready for pickup"
- [ ] **Step 8: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm test:e2e tests/e2e/journey.spec.ts`; all pass**
- [ ] **Step 9: Commit: "Check renters once per account and reuse approved drivers"**

---

### Task 9: Host applications and car type limits

**Files:**
- Create: `src/app/host/layout.tsx`, `src/app/host/apply/page.tsx`, `src/app/host/apply/ApplyForm.tsx`, `src/app/host/apply/actions.ts`, `src/app/host/settings/page.tsx`, `src/app/host/settings/actions.ts`
- Create: `src/app/api/host/documents/route.ts`
- Create: `src/app/admin/hosts/page.tsx`, `src/app/admin/hosts/[id]/page.tsx`, `src/app/admin/hosts/actions.ts`
- Modify: `src/components/admin/AdminNav.tsx` (add "Hos / Hosts" and, in Task 10, "Senarai / Listings")
- Modify: `src/app/admin/settings/page.tsx`, `actions.ts` (the six host settings)
- Modify: `src/app/admin/fleet/page.tsx`, `actions.ts` (`saveModelAction` gains the three limits and drops rate, deposit and buffer)
- Modify: `src/lib/email/outbox.ts`, `src/lib/email/templates.ts`
- Modify: `src/components/SiteChrome.tsx` (link "Jadi hos / Become a host" to `/host/apply`, or "Kereta saya / My cars" to `/host` for approved hosts)

**Interfaces:**
- Consumes: `getHost`, `postcodeAllowed`, `rateIssues` (Task 5).
- Produces, actions:
  - `applyAsHostAction(_prev: FormState, form: FormData): Promise<FormState>`: fields `legal_name`, `id_number`, `display_name`, `phone`, `address`, `postcode`, `bank_name`, `bank_account_name`, `bank_account_no`, `accept_terms`. Refuses a postcode outside `host_postcodes` with "Buat masa ini hanya penduduk Bangi boleh menjadi hos. / For now only Bangi residents can host." Requires an active `mykad` and `address_proof` document. Saves status `applied` with `terms_version` and `terms_accepted_at`. A rejected applicant may apply again.
  - `saveHostDetailsAction(_prev, form)` on `/host/settings`: an approved host changes `display_name`, `phone` and the three bank fields. Legal name, MyKad number, address and postcode can only be changed by an admin.
  - `decideHostAction(_prev, form)`: admin only; `decision` in `approved | rejected | suspended`, `note` required unless approving.
- Produces, upload: `POST /api/host/documents` with `kind`, `file` and optional `vehicle_id`. The caller must have a host row; for vehicle kinds the vehicle must be theirs. Path `{host_id}/{kind}-{uuid}.{ext}` in `host-documents`. A new upload supersedes the previous active one of the same kind and vehicle.
- Produces, email:
  - `EnqueueInput.bookingId` becomes optional, and `processOutbox` renders without a booking when `booking_id` is null.
  - The recipient `'host'` resolves to the email of the booking's host user, or to the admin alert address for the business host.
  - New templates: `admin_host_applied`, `host_approved`, `host_rejected`, `host_suspended`.
- Produces: `saveModelAction` refuses limits that a `listed` or `pending_review` car of that type would break, and the error names those cars by registration number.

- [ ] **Step 1: Add unit tests in `tests/unit/core.test.ts`**

```ts
it('renders host emails without a booking, in both languages', () => {
  for (const locale of ['ms', 'en'] as const) {
    const mail = renderEmail('host_approved', { booking: null, modelName: '', settings, locale, data: { name: 'Aina' }, appUrl: 'https://x.test' });
    expect(mail.subject).not.toBe('');
    expect(mail.text).toContain('https://x.test/host');
  }
});
```

- [ ] **Step 2: Run it; confirm failure. Then make `Context.booking` nullable and add the four templates**
- [ ] **Step 3: Build the apply page.** Signed-out visitors go to sign-in with `next=/host/apply`. The page shows the host terms from settings in the current language, and after applying shows the status with any `decision_note`.
- [ ] **Step 4: Build the upload route, following `src/app/api/uploads/document/route.ts`**
- [ ] **Step 5: Build the admin queue and detail page.** The detail page shows the application and short-lived links to the two documents through `signedUrl`.
- [ ] **Step 6: Add the limits to the fleet page with the conflict check, and add the host settings**
- [ ] **Step 7: Add an end-to-end test `tests/e2e/host.spec.ts`: "applies with a Bangi postcode, is refused with another postcode, and is approved by the admin"**
- [ ] **Step 8: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm test:e2e tests/e2e/host.spec.ts`; all pass**
- [ ] **Step 9: Commit: "Add host applications with a Bangi postcode check and admin approval"**

---

### Task 10: Listings for hosts and admin approval

**Files:**
- Create: `src/app/host/page.tsx` (my cars), `src/app/host/cars/new/page.tsx`, `src/app/host/cars/[id]/page.tsx`, `src/app/host/cars/[id]/CarForm.tsx`, `src/app/host/cars/actions.ts`
- Create: `src/app/api/host/vehicle-photos/route.ts`
- Create: `src/app/admin/listings/page.tsx`, `src/app/admin/listings/[id]/page.tsx`, `src/app/admin/listings/actions.ts`
- Modify: `src/app/admin/fleet/page.tsx`, `actions.ts` (`saveVehicleAction` removed; the business's cars are edited through `/admin/listings/[id]`)
- Modify: `src/lib/email/templates.ts`

**Interfaces:**
- Consumes: `assertHost`, `assertHostVehicle`, `listingMissing`, `rateIssues`, `vehicleAgeOk`, `needsReview`, `POST /api/host/documents`.
- Produces, actions in `src/app/host/cars/actions.ts`:
  - `saveCarAction(_prev, form)`: creates (status `draft`) or updates. Fields: `model_id`, `registration_no`, `model_year`, `colour`, `description_ms`, `description_en`, `daily_rate`, `deposit`, `area`, `address`, `postcode`, `pickup_instructions_ms`, `pickup_instructions_en`, `prep_buffer_minutes`, `road_tax_expiry`, `insurance_expiry`. Refuses a rate or deposit outside the car type's limits and a car that fails `vehicleAgeOk`. Updating a `listed` car sets `pending_review` when `needsReview` is true.
  - `submitCarAction(_prev, form)`: refuses while `listingMissing` returns anything; sets `pending_review`; queues `admin_listing_submitted`.
  - `setCarPausedAction(_prev, form)`: toggles `listed` and `paused` only.
  - `removeCarPhotoAction`, `reorderCarPhotosAction`.
- Produces, upload: `POST /api/host/vehicle-photos` with `vehicle_id` and `file` (images only, at most 10 per car), stored in `listing-photos` at `{vehicle_id}/{uuid}.{ext}`.
- Produces, admin action `decideListingAction(_prev, form)`: `decision` in `listed | rejected | suspended`, `note` required unless listing. Admins can also save any car through the same form, without the review reset.
- Produces, templates: `admin_listing_submitted`, `listing_approved`, `listing_rejected`.

- [ ] **Step 1: Extend `tests/e2e/host.spec.ts`: "an approved host adds a car, cannot price it above the limit, submits it, and the admin lists it"**
- [ ] **Step 2: Build the host pages and actions.** The edit page shows the status, the review note and a checklist built from `listingMissing`.
- [ ] **Step 3: Build the photo upload route and the admin listing pages**
- [ ] **Step 4: Run `pnpm typecheck && pnpm lint && pnpm test:e2e tests/e2e/host.spec.ts`; all pass**
- [ ] **Step 5: Commit: "Let hosts list cars and admins approve them"**

---

### Task 11: Handover by hosts, host bookings and calendar

**Files:**
- Create: `supabase/migrations/20261203000700_handover_steps.sql`
- Create: `src/lib/handover.ts`
- Create: `src/app/host/bookings/page.tsx`, `src/app/host/bookings/[id]/page.tsx`, `src/app/host/bookings/[id]/actions.ts`, `src/app/host/calendar/page.tsx`, `src/app/host/calendar/actions.ts`
- Create: `src/app/api/handover-photos/route.ts`, `src/app/api/handover-photos/[id]/route.ts`; delete `src/app/api/admin/handover-photos/`
- Modify: `src/app/admin/bookings/[id]/actions.ts`, `page.tsx` (use `src/lib/handover.ts`); `src/app/admin/calendar/actions.ts` (blocks use the shared check)
- Modify: `src/app/(site)/bookings/[id]/page.tsx` (exact address and pickup instructions from the car once ready; handover photos visible to the renter)
- Test: `tests/db/listings.test.ts`, `tests/e2e/host.spec.ts`, `tests/e2e/journey.spec.ts`

**Interfaces:**
- Consumes: `assertHost`, `getHostBooking`, `booking_drivers_ready`.
- Produces, migration: `handovers.completed_at timestamptz` (backfilled from `recorded_at`), `handovers.problem boolean default false`, `handovers.problem_note text default ''`, `bookings.handover_refused_at timestamptz`, `bookings.handover_refused_note text`.
- Produces, `src/lib/handover.ts`:
  - `type HandoverActor = { user: SessionUser; role: 'admin' | 'host' }`
  - `saveHandoverReadings(input: { bookingId: string; kind: 'pickup' | 'return'; mileageKm: number; fuelEighths: number; notes: string; problem?: boolean; problemNote?: string }, actor: HandoverActor): Promise<FormState>`: creates or updates the record. It does not change `rental_status`.
  - `confirmHandover(input: { bookingId: string; kind: 'pickup' | 'return' }, actor: HandoverActor): Promise<FormState>`: needs at least 4 photos on the record. A pickup also needs the booking ready (paid, `booking_drivers_ready`, agreement signed) and the car's road tax and insurance not expired today. Sets `completed_at` and `rental_status`. A return with `problem` queues `admin_return_problem`.
  - `refuseHandover(input: { bookingId: string; note: string }, actor: HandoverActor): Promise<FormState>`: only before pickup; sets the two refused fields; queues `admin_handover_refused`.
  - `MIN_HANDOVER_PHOTOS = 4`
- Produces, host actions wrapping the three functions after checking the booking is the host's; `createHostBlockAction` and `removeHostBlockAction` for the host's own cars.
- Produces, upload: `POST /api/handover-photos` accepts an admin, or the host who owns the booking's car.
- Produces, templates: `host_booking_paid`, `admin_return_problem`, `admin_handover_refused`, `admin_booking_on_unlisted_car`.

- [ ] **Step 1: Write the failing tests.** In `tests/db/listings.test.ts`:

```ts
it('lets a host read handovers and photos for their own cars only', async () => {
  const mine = await asUser(db, userA, () => db.query('select booking_id from handovers'));
  expect(mine.rows.map((r) => r.booking_id)).toEqual([confirmedBooking]);
});
```

In `tests/e2e/host.spec.ts`: "a host cannot confirm a pickup with 3 photos, confirms it with 4, and sees the driver's name and last four licence characters but no document links".

- [ ] **Step 2: Run them; confirm failure**
- [ ] **Step 3: Write the migration; extract `handoverAction` into `src/lib/handover.ts` as the three functions; point the admin page at them**
- [ ] **Step 4: Build the host bookings list, the booking page (readings, photos, confirm, problem tick, "cannot hand over"), and the calendar with blocked dates**
- [ ] **Step 5: Replace the photo routes**
- [ ] **Step 6: Update `tests/e2e/journey.spec.ts` for the two-step handover with 4 photos**
- [ ] **Step 7: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm test:e2e`; all pass**
- [ ] **Step 8: Commit: "Let hosts hand cars over with readings and photos"**

---

### Task 12: Agreement, expiry reminders, admin overview and launch checklist

**Files:**
- Modify: `src/lib/agreements.ts`, `src/app/admin/agreement/page.tsx` (placeholder list)
- Modify: `src/app/api/cron/tick/route.ts`; create `src/lib/host/expiry.ts`
- Modify: `src/app/admin/page.tsx`, `src/app/admin/bookings/page.tsx`, `src/app/admin/calendar/page.tsx` (filter by host)
- Modify: `src/lib/settings.ts` (launch checklist)
- Modify: `README.md`
- Test: `tests/unit/core.test.ts`

**Interfaces:**
- Produces, agreement: `AGREEMENT_PLACEHOLDERS` gains `host_name` (the host's `legal_name`) and `platform_name` (`settings.display_name`). `pickup_area` renders the car's `area`. `company_name` stays for templates already published. The details hash includes the host name.
- Produces, `src/lib/host/expiry.ts`:
  - `daysUntil(dateKey: string, today: Date): number`
  - `sendExpiryReminders(): Promise<number>`: queues `host_document_expiring` once per car, document and expiry date (`dedupeKey = expiry:{vehicleId}:{kind}:{date}`) when exactly 30 days or fewer remain.
  - `flagExpiredListings(): Promise<number>`: queues `admin_listing_expired` once per car and date when a listed car's road tax or insurance has expired. The car stays `listed`; `quote_vehicle` and `confirmHandover` already refuse it.
- Produces, admin Today page: three new lists: host applications waiting, listings waiting, and "upcoming bookings on cars that are paused, suspended, expired or whose host is suspended".
- Produces, launch checklist: `units` checks every `listed` car of the business has a registration number; `pickup` checks the business's listed cars have pickup instructions in both languages; `rates` and `deposit` items are replaced by `limits` ("Had harga untuk setiap jenis kereta / Price limits for every car type"); new `host_terms` item (both languages filled).

- [ ] **Step 1: Write the failing unit tests**

```ts
it('fills the host name into the agreement', () => {
  expect(renderTemplate('Antara {{host_name}} dan {{renter_name}} melalui {{platform_name}}', { host_name: 'Aina Binti Ali', renter_name: 'Tan', platform_name: 'Bangi Car Rental' }))
    .toBe('Antara Aina Binti Ali dan Tan melalui Bangi Car Rental');
});
it('counts days to an expiry date in Kuala Lumpur time', () => {
  expect(daysUntil('2027-01-02', new Date('2026-12-03T01:00:00Z'))).toBe(30);
  expect(daysUntil('2026-12-03', new Date('2026-12-03T17:00:00Z'))).toBe(-1);
});
```

- [ ] **Step 2: Run them; confirm failure; implement**
- [ ] **Step 3: Add the host filter and the three Today lists; update the launch checklist**
- [ ] **Step 4: Update `README.md`: hosts, listings, the `community_bookings_enabled` switch, per-account driver checks, and a note that the owner must publish a new agreement template that names `{{host_name}}` and rewords the documents clause to "used to manage your rentals on this platform"**
- [ ] **Step 5: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm test:e2e`; all pass**
- [ ] **Step 6: Commit: "Name the host in agreements, remind hosts of expiring documents and extend the admin overview"**

---

## After the last task

- [ ] Run the whole suite once more: `pnpm test && pnpm typecheck && pnpm lint && pnpm build && pnpm test:e2e`.
- [ ] On a copy of production data, run `supabase db push` and check: the Serena is listed under the business host, existing bookings open, existing approved drivers show as approved on their owner's account.
- [ ] Hand the owner this list to do after deploying: fill in the host terms, set price limits per car type, enter the Serena's road tax and insurance dates, publish the reworded agreement in both languages. `community_bookings_enabled` stays off until stage 2.
