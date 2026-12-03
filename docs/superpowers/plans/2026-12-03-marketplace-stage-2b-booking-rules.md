# Marketplace Stage 2B: Booking Rules Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Renters can cancel on their own under the car's cancellation rule, hosts can cancel, mark a no-show and accept or decline requests, and the money follows automatically; after this plan community bookings can be switched on.

**Architecture:** One pure function decides what a cancellation costs each side. A cancellation first changes the booking and stores that outcome, then a settlement step issues the refunds and the host's earning, each with its own idempotency key, and a cron step finishes any settlement that was interrupted. Request-first booking reuses the existing hold on the calendar with no payment until the host accepts.

**Tech Stack:** Next.js 16.4.6, React 19, Supabase, Billplz and Stripe, zod, vitest with PGlite, Playwright, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-03-community-marketplace-design.md` (stage 2, second half). Depends on plan 2A (`2026-12-03-marketplace-stage-2a-money.md`) being merged: it uses `issueRefund` with purposes, `refundable`, `host_ledger`, `record_host_ledger_entry`, the deposit release, and the local test stack.

## Global Constraints

- Everything in plan 2A's Global Constraints applies, including the rules that keep migrations acceptable to the production connector (no `DROP FUNCTION`, `DROP CONSTRAINT`, `DROP INDEX` or `DELETE`, even in a function body; never change a function's argument list; never alter an existing check constraint; views gain columns only at the end).
- Work on a branch named `marketplace-stage-2b`. Migrations are numbered from `20261205000100`.
- A cancellation never refunds more than `refundable(...)` allows for each purpose.
- Every money step in a settlement has an idempotency key that starts with `cancel:{bookingId}:`.
- Integration and browser tests run only with `pnpm test:local`.

## Rules decided for this plan

These follow the spec where it speaks and are the designer's calls elsewhere. The owner can change any of them.

- **Presets.** Flexible: full refund up to 24 hours before pickup, none after. Moderate: full up to 72 hours before, 50% after. Strict: full up to 168 hours before, 50% up to 72 hours before, none after. A cancellation exactly on a boundary gets the better tier. The numbers live in settings; the rule in force is copied onto each booking.
- **What a refund percentage applies to.** The rental only. The service fee comes back only with a 100% refund. The deposit always comes back in full.
- **What the host earns from a cancellation.** The part of the rental that is kept, less commission at the booking's rate, payable at once.
- **Host cancellation.** The renter gets everything back. The host is charged the penalty in settings (RM50 to start). Three host cancellations in 90 days flag the host for the admin. The business's cars are cancelled by an admin, with no penalty.
- **No-show.** The host may mark it once 120 minutes have passed since the pickup time. It is settled as a cancellation at the preset's last tier.
- **Verification deadline.** The deadline is `verification_deadline_hours` before pickup, but never earlier than 3 hours after payment. At the deadline a booking is cancelled as if the renter cancelled then, but only when the renter still owes something (a driver in draft or needing a correction, or an agreement waiting for their signature). When the booking is waiting for the admin's review, the admin is alerted and nothing is cancelled. The renter is reminded 24 hours before the deadline.
- **Expired papers at pickup.** A booking whose pickup time arrives while the car's road tax or insurance is expired is cancelled as a host cancellation.
- **Request-first.** The host has `host_response_hours` (12) to answer; no answer is a lapse. After acceptance the renter has `payment_window_hours` (12) to pay. Both end no later than the booking's lead time before pickup. The dates are held throughout.
- **Date changes.** The host of the car decides. A change is only possible when the number of days stays the same, so the price does not change.

## Review Focus

1. A renter cancels exactly 72 hours before pickup on a Moderate car: full refund. One second later: 50%. (Task 2)
2. An admin already refunded part of the rental by hand, then the renter cancels: the automatic refund is capped at what is left. (Task 2)
3. A settlement is interrupted after the first refund: the cron finishes it, and no refund or earning is issued twice. (Task 2)
4. Two renters request the same dates on a request-first car: the second is told the car is unavailable. (Task 7)
5. A host accepts a request after it lapsed, or twice: refused, and the dates are not held again. (Task 7)
6. A host marks a no-show 119 minutes after the pickup time: refused. (Task 5)

## File Structure

| File | Responsibility |
|---|---|
| `supabase/migrations/20261205000100_cancellation_presets.sql` | Preset settings, the car's preset, the booking's policy and outcome columns |
| `supabase/migrations/20261205000200_cancellation_earning.sql` | `record_cancellation_earning`, `mark_booking_cancelled` |
| `supabase/migrations/20261205000300_requests.sql` | Booking mode, approval columns, `create_vehicle_request`, `respond_to_request`, view columns |
| `supabase/migrations/20261205000400_handover_notes.sql` | Notes that only hosts and admins can read |
| `src/lib/cancellation-rules.ts` | Pure: presets, the refund percentage, the outcome |
| `src/lib/cancellation.ts` | Cancel, settle, retry |
| `src/lib/deadlines.ts` | Verification deadline, no-show time, expired papers at pickup |
| `src/lib/requests.ts` | Request-first: create, answer, lapse, pay |
| `tests/db/booking-rules.test.ts`, `tests/unit/cancellation-rules.test.ts`, `tests/unit/deadlines.test.ts`, `tests/e2e/booking-rules.spec.ts` | Tests |

Modified: `src/lib/types.ts`, `src/lib/host/listings.ts`, `rules.ts`, `car-form.ts`, `src/lib/handover.ts`, `src/lib/payments.ts`, `src/lib/email/templates.ts`, `src/lib/settings.ts`, `src/lib/image-metadata.ts`, `src/app/(site)/cars/[id]/page.tsx`, `src/app/(site)/book/**`, `src/app/(site)/bookings/[id]/**`, `src/app/host/bookings/**`, `src/app/host/cars/**`, `src/app/admin/bookings/[id]/**`, `src/app/admin/hosts/**`, `src/app/admin/listings/**`, `src/app/admin/settings/**`, `src/app/admin/page.tsx`, `src/app/api/cron/tick/route.ts`, `src/app/api/host/**`, `scripts/cleanup-test-data.mjs`, `README.md`.

---

### Task 1: Cancellation presets on cars and bookings

**Files:**
- Create: `supabase/migrations/20261205000100_cancellation_presets.sql`, `src/lib/cancellation-rules.ts`, `tests/unit/cancellation-rules.test.ts`, `tests/db/booking-rules.test.ts`
- Modify: `src/lib/types.ts`, `src/lib/host/listings.ts`, `car-form.ts`, `src/app/host/cars/[id]/CarForm.tsx`, `src/app/(site)/cars/[id]/page.tsx`, `src/app/(site)/book/page.tsx`, `src/app/admin/settings/page.tsx`, `actions.ts`

**Interfaces:**
- Produces, settings: `cancellation_presets jsonb not null`, defaulting to
  `{"flexible":{"tiers":[{"hours_before":24,"refund_pct":100}],"after_pct":0},"moderate":{"tiers":[{"hours_before":72,"refund_pct":100}],"after_pct":50},"strict":{"tiers":[{"hours_before":168,"refund_pct":100},{"hours_before":72,"refund_pct":50}],"after_pct":0}}`;
  `host_cancel_penalty_sen int not null default 5000`, `host_cancel_flag_count int not null default 3`, `host_cancel_flag_days int not null default 90`, `no_show_wait_minutes int not null default 120`.
- Produces, columns: `vehicles.cancellation_preset text not null default 'moderate' check (cancellation_preset in ('flexible','moderate','strict'))`; on `bookings`: `cancellation_policy jsonb` (`{ preset, tiers, after_pct }`), `cancelled_by text check (cancelled_by in ('renter','host','admin','no_show','system'))`, `cancellation_outcome jsonb`, `cancellation_settled_at timestamptz`.
- Produces, `quote_vehicle` (replaced in place) adds the key `cancellation_policy`, built from the car's preset and the settings. `create_vehicle_hold` (replaced in place) stores it on the booking.
- Produces, `src/lib/cancellation-rules.ts`:
  - `type CancellationPolicy = { preset: 'flexible' | 'moderate' | 'strict'; tiers: { hours_before: number; refund_pct: number }[]; after_pct: number }`
  - `refundPct(policy: CancellationPolicy, startsAt: Date, now: Date): number`: the `refund_pct` of the first tier (largest `hours_before` first) whose boundary has not passed (`startsAt - now >= hours_before`), else `after_pct`.
  - `describePolicy(policy: CancellationPolicy, locale: Locale): string[]`: one plain sentence per tier, plus "Deposit sentiasa dipulangkan. / The deposit is always returned."
  - `validatePresets(value: unknown): CancellationPresets | null`: tiers sorted by descending hours, percentages 0 to 100 and not increasing.
- Produces: the car form has a "Peraturan pembatalan / Cancellation rule" choice (not a reviewed field); the car page and the quote page show `describePolicy`; admin settings edit the preset numbers and the four other settings.

- [ ] **Step 1: Write the failing unit tests**

```ts
const moderate = { preset: 'moderate', tiers: [{ hours_before: 72, refund_pct: 100 }], after_pct: 50 } as const;
const strict = { preset: 'strict', tiers: [{ hours_before: 168, refund_pct: 100 }, { hours_before: 72, refund_pct: 50 }], after_pct: 0 } as const;
const start = new Date('2031-01-10T02:00:00Z');
const before = (h: number, extraMs = 0) => new Date(start.getTime() - h * 3600_000 + extraMs);
it('gives the better tier exactly on a boundary', () => {
  expect(refundPct(moderate, start, before(72))).toBe(100);
  expect(refundPct(moderate, start, before(72, 1000))).toBe(50);
  expect(refundPct(strict, start, before(168))).toBe(100);
  expect(refundPct(strict, start, before(100))).toBe(50);
  expect(refundPct(strict, start, before(71))).toBe(0);
  expect(refundPct(strict, start, new Date(start.getTime() + 1))).toBe(0);
});
it('rejects presets whose refund grows as pickup gets nearer', () => {
  expect(validatePresets({ flexible: { tiers: [{ hours_before: 24, refund_pct: 50 }], after_pct: 80 }, moderate, strict })).toBeNull();
});
```

- [ ] **Step 2: Write the failing database test**: a hold on a car with preset `strict` stores `cancellation_policy` with preset `strict` and two tiers, and later changes to the settings do not alter the booking.
- [ ] **Step 3: Run; confirm failure; implement the migration, the rules, the form field and the three displays**
- [ ] **Step 4: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build`; commit: "Give each car a cancellation rule and copy it onto the booking"**

---

### Task 2: What a cancellation costs, and settling it

**Files:**
- Create: `supabase/migrations/20261205000200_cancellation_earning.sql`, `src/lib/cancellation.ts`
- Modify: `src/lib/cancellation-rules.ts`, `tests/unit/cancellation-rules.test.ts`, `tests/db/booking-rules.test.ts`, `src/app/api/cron/tick/route.ts`

**Interfaces:**
- Consumes: `issueRefund`, `refundable` (2A Task 5), `record_host_ledger_entry` and the ledger's `'earning:' || booking id` key (2A Task 8), `cancel_booking` (existing).
- Produces, `cancellation-rules.ts`:
  - `type CancelBy = 'renter' | 'host' | 'admin_policy' | 'admin_full' | 'no_show' | 'deadline' | 'expired_papers'`
  - `type CancellationOutcome = { by: CancelBy; refundPct: number; rentalRefundSen: number; serviceFeeRefundSen: number; depositRefundSen: number; keptRentalSen: number; commissionSen: number; hostEarningSen: number; hostPenaltySen: number }`
  - `cancellationOutcome(input: { by: CancelBy; policy: CancellationPolicy; startsAt: Date; now: Date; rentalSen: number; serviceFeeSen: number; depositSen: number; commissionPct: number; hostIsBusiness: boolean; penaltySen: number }): CancellationOutcome`
    - `renter`, `admin_policy`, `deadline`: `refundPct` from `refundPct(...)`. `no_show`: `after_pct`. `host`, `admin_full`, `expired_papers`: 100.
    - `rentalRefundSen = round(rental × refundPct / 100)`; `serviceFeeRefundSen` is the whole fee when `refundPct` is 100, else 0; `depositRefundSen` is the whole deposit; `keptRentalSen = rental − rentalRefundSen`; `commissionSen = round(kept × commissionPct / 100)`; `hostEarningSen = kept − commission`.
    - `hostPenaltySen` is `penaltySen` for `host` and `expired_papers` when the host is not the business, else 0.
- Produces, SQL:
  - `mark_booking_cancelled(p_booking_id uuid, p_by text, p_outcome jsonb, p_reason text, p_actor uuid) returns boolean`: calls the existing `cancel_booking`; when it returns true, stores `cancelled_by` (mapping `admin_policy` and `admin_full` to `'admin'`, `deadline` and `expired_papers` to `'system'`), `cancellation_outcome`, and leaves `cancellation_settled_at` null.
  - `record_cancellation_earning(p_booking_id uuid, p_amount_sen int) returns text`: a ledger row `kind 'earning'`, key `'earning:' || booking id`, payable now; `'skipped'` when the amount is 0.
- Produces, `src/lib/cancellation.ts`:
  - `cancelBooking(input: { bookingId: string; by: CancelBy; reason: string; actor: SessionUser | null }): Promise<{ ok: true; outcome: CancellationOutcome } | { ok: false; code: 'not_cancellable' | 'failed' }>`: loads the booking, computes the outcome with the current time, calls `mark_booking_cancelled`, then `settleCancellation`.
  - `settleCancellation(bookingId: string): Promise<boolean>`: from the stored outcome, issues up to three refunds, each capped by `refundable(...)`, with keys `cancel:{id}:rental`, `cancel:{id}:service_fee`, `cancel:{id}:deposit` (the deposit only when it was paid online); records the earning; records the penalty with key `cancel:{id}:penalty`; then sets `cancellation_settled_at` and queues `booking_cancelled` to the renter and `host_booking_cancelled` to `'host'`. Returns false, leaving `cancellation_settled_at` null, when any step failed.
  - `settlePendingCancellations(): Promise<number>`: retries bookings that are cancelled, have an outcome and no `cancellation_settled_at`. The cron calls it every tick.
- A booking that was never paid has nothing to settle: the outcome is all zeros and it is marked settled at once.

- [ ] **Step 1: Write the failing unit tests**

```ts
const base = { policy: moderate, startsAt: start, rentalSen: 24000, serviceFeeSen: 1200, depositSen: 20000, commissionPct: 10, hostIsBusiness: false, penaltySen: 5000 };
it('refunds everything to a renter who cancels in time', () => {
  expect(cancellationOutcome({ ...base, by: 'renter', now: before(80) })).toMatchObject({ refundPct: 100, rentalRefundSen: 24000, serviceFeeRefundSen: 1200, depositRefundSen: 20000, hostEarningSen: 0, hostPenaltySen: 0 });
});
it('keeps half for the host, less commission, when the renter cancels late', () => {
  expect(cancellationOutcome({ ...base, by: 'renter', now: before(10) })).toMatchObject({ refundPct: 50, rentalRefundSen: 12000, serviceFeeRefundSen: 0, depositRefundSen: 20000, keptRentalSen: 12000, commissionSen: 1200, hostEarningSen: 10800 });
});
it('refunds everything and charges the penalty when the host cancels', () => {
  expect(cancellationOutcome({ ...base, by: 'host', now: before(1) })).toMatchObject({ refundPct: 100, serviceFeeRefundSen: 1200, hostEarningSen: 0, hostPenaltySen: 5000 });
  expect(cancellationOutcome({ ...base, by: 'host', hostIsBusiness: true, now: before(1) }).hostPenaltySen).toBe(0);
});
it('treats a no-show as the last tier', () => {
  expect(cancellationOutcome({ ...base, by: 'no_show', now: new Date(start.getTime() + 3 * 3600_000) })).toMatchObject({ refundPct: 50, hostEarningSen: 10800 });
});
```

- [ ] **Step 2: Write the failing database tests**: `mark_booking_cancelled` stores the outcome and frees the dates; it returns false for a picked-up booking; `record_cancellation_earning` shares its key with `record_host_earning`, so only one of the two can ever be recorded for a booking.
- [ ] **Step 3: Write unit tests for `settleCancellation` with the fake Supabase client in `tests/unit/fake-supabase.ts`**: an admin's earlier RM100 rental refund caps the automatic one; a second run after a failed deposit refund issues only the deposit refund.
- [ ] **Step 4: Run; confirm failure; implement; run `pnpm test && pnpm typecheck && pnpm lint`**
- [ ] **Step 5: Commit: "Work out what a cancellation costs each side and settle it step by step"**

---

### Task 3: Renters cancel on their own; admins choose how

**Files:**
- Modify: `src/app/(site)/bookings/[id]/page.tsx`, `actions.ts`, `RequestForms.tsx`, `src/app/admin/bookings/[id]/page.tsx`, `actions.ts`, `src/lib/email/templates.ts`
- Test: `tests/e2e/booking-rules.spec.ts`

**Interfaces:**
- Consumes: `cancelBooking`, `cancellationOutcome`, `describePolicy` (Tasks 1 and 2).
- Produces, renter: the cancellation request form is replaced by a "Batalkan tempahan / Cancel booking" section that shows the rule, the refund the renter would get right now (each line and the total), and a confirm step. `cancelOwnBookingAction(_prev, form)` requires the booking to be the caller's, confirmed and not picked up, and calls `cancelBooking` with `by: 'renter'`. Pending cancellation requests made before this release stay visible to the admin and are decided as today.
- Produces, admin: `cancelBookingAction` gains a required choice, "ikut peraturan kereta / apply the car's rule" (`admin_policy`) or "bayaran balik penuh / full refund" (`admin_full`), and shows the amounts before confirming.
- Produces, templates: `booking_cancelled` lists what is refunded and how (card refund, or a bank transfer that needs bank details); `host_booking_cancelled` tells the host who cancelled and what they earn.

- [ ] **Step 1: Write the e2e tests**: "a renter cancels a Moderate booking a week ahead and sees a full refund queued"; "a renter cancels the day before and the host earns half less commission".
- [ ] **Step 2: Implement; run `pnpm test && pnpm typecheck && pnpm lint && pnpm build && pnpm test:local`**
- [ ] **Step 3: Commit: "Let renters cancel on their own and admins choose the refund rule"**

---

### Task 4: Hosts cancel, with a penalty

**Files:**
- Modify: `src/app/host/bookings/[id]/page.tsx`, `actions.ts`, `src/app/admin/page.tsx`, `src/app/admin/hosts/[id]/page.tsx`, `src/lib/host/rules.ts`, `src/lib/email/templates.ts`
- Test: `tests/unit/host-rules.test.ts`, `tests/e2e/booking-rules.spec.ts`

**Interfaces:**
- Produces: `cancelAsHostAction(_prev, form)`: the booking is on the host's car, confirmed, not picked up; a reason of at least 10 characters; shows the penalty before confirming; calls `cancelBooking` with `by: 'host'`.
- Produces, `hostCancellationFlag(cancelledAt: Date[], now: Date, count: number, days: number): boolean` in `src/lib/host/rules.ts`.
- Produces: when the flag becomes true, `admin_host_cancellations` is queued once per host per day; the admin Today page lists flagged hosts; the admin host page shows the host's cancellations in the window.

- [ ] **Step 1: Write the failing unit test**: three cancellations within 90 days flag; the third on day 91 does not.
- [ ] **Step 2: Add the e2e test**: "a host cancels, the renter is refunded in full, the host's balance drops by RM50".
- [ ] **Step 3: Implement; run the full checks and `pnpm test:local`; commit: "Let hosts cancel a booking, with a penalty and a flag for repeat cancellations"**

---

### Task 5: No-shows and refused handovers

**Files:**
- Create: `src/lib/deadlines.ts`, `tests/unit/deadlines.test.ts`
- Modify: `src/app/host/bookings/[id]/page.tsx`, `actions.ts`, `src/app/admin/bookings/[id]/page.tsx`, `actions.ts`, `src/lib/handover.ts`

**Interfaces:**
- Produces, `src/lib/deadlines.ts`: `noShowFrom(startsAt: Date, waitMinutes: number): Date`; `canMarkNoShow(booking: { status; rental_status; starts_at }, now: Date, waitMinutes: number): boolean`.
- Produces: `markNoShowAction(_prev, form)` for the host of the car and for admins: allowed only when `canMarkNoShow` is true; calls `cancelBooking` with `by: 'no_show'`.
- Produces: on the admin booking page, a booking with `handover_refused_at` set gets two actions, "kira sebagai tidak hadir / treat as a no-show" and "bayaran balik penuh / full refund", which call `cancelBooking` with `no_show` or `admin_full`.

- [ ] **Step 1: Write the failing unit tests**: with a 120-minute wait, 119 minutes after pickup is false and 120 is true; a picked-up or cancelled booking is false.
- [ ] **Step 2: Implement; add the e2e test "a host cannot mark a no-show early, marks it after the wait, and earns under the last tier"**
- [ ] **Step 3: Run the full checks and `pnpm test:local`; commit: "Add no-shows and let the admin settle a refused handover"**

---

### Task 6: Deadlines the app enforces by itself

**Files:**
- Modify: `src/lib/deadlines.ts`, `tests/unit/deadlines.test.ts`, `src/app/api/cron/tick/route.ts`, `src/lib/email/templates.ts`, `src/app/(site)/bookings/[id]/page.tsx`

**Interfaces:**
- Produces, `deadlines.ts`:
  - `verificationDeadline(startsAt: Date, paidAt: Date, deadlineHours: number): Date`: the later of `startsAt − deadlineHours` and `paidAt + 3 hours`.
  - `renterOwes(state: BookingState, drivers: Pick<Driver, 'status'>[]): boolean`: true when any driver is `draft` or `correction_requested`, or the next action is `sign`.
  - `enforceVerificationDeadlines(): Promise<{ cancelled: number; alerted: number; reminded: number }>`: for confirmed, not-started bookings past their deadline and not ready: cancels with `by: 'deadline'` when `renterOwes`, otherwise queues `admin_verification_overdue` once. Queues `verification_reminder` once when 24 hours or less remain and the renter owes something.
  - `cancelForExpiredPapers(): Promise<number>`: confirmed, not-started bookings whose pickup time has arrived while the car's road tax or insurance is expired are cancelled with `by: 'expired_papers'`.
- Produces: the cron runs both, each in its own `run()`. The renter's booking page shows the deadline.

- [ ] **Step 1: Write the failing unit tests** for `verificationDeadline` (a booking paid 2 hours before the normal deadline gets 3 hours from payment) and `renterOwes`.
- [ ] **Step 2: Implement; add unit tests for the two cron functions with the fake Supabase client (one booking per branch)**
- [ ] **Step 3: Run the full checks; commit: "Cancel unverified bookings at the deadline and bookings whose car papers expired"**

---

### Task 7: Request-first booking in the database

**Files:**
- Create: `supabase/migrations/20261205000300_requests.sql`
- Modify: `tests/db/booking-rules.test.ts`, `tests/db/listings.test.ts` (view column list), `src/lib/types.ts`

**Interfaces:**
- Produces, settings: `host_response_hours int not null default 12`, `payment_window_hours int not null default 12` (each 1 to 72).
- Produces, columns: `vehicles.booking_mode text not null default 'instant' check (booking_mode in ('instant','request'))`; on `bookings`: `approval_status text not null default 'not_required' check (approval_status in ('not_required','pending','accepted','declined','lapsed'))`, `host_respond_by timestamptz`, `pay_by timestamptz`.
- Produces, functions:
  - `create_vehicle_request(...)` with the same parameters as `create_vehicle_hold`: raises `INSTANT_ONLY` for an instant car; otherwise creates the booking as `create_vehicle_hold` does, with `approval_status 'pending'`, `host_respond_by = least(now + host_response_hours, starts_at − lead_time_hours)`, and the hold and `hold_expires_at` ending at `host_respond_by`. Raises `TOO_LATE_TO_REQUEST` when that time is not in the future. Queues `host_request_received` to `'host'`.
  - `create_vehicle_hold` (replaced in place) raises `REQUEST_ONLY` for a request car.
  - `respond_to_request(p_booking_id uuid, p_accept boolean, p_actor uuid) returns text`: only while `approval_status = 'pending'` and `host_respond_by > now()` (else `'too_late'`). Accept: `'accepted'`, `pay_by = least(now + payment_window_hours, starts_at − lead_time_hours)`, the hold and `hold_expires_at` extended to `pay_by`, `request_accepted` queued to the renter. Decline: `'declined'`, the hold's `expires_at` and `hold_expires_at` set to now so the existing release picks it up, `request_declined` queued.
  - `lapse_requests() returns int`: sets `'lapsed'` on pending requests past `host_respond_by` and queues `request_lapsed` to the renter and `host_request_lapsed` to `'host'`.
- Produces, view `host_bookings` gains at the end: `approval_status`, `host_respond_by`, `pay_by`.
- The existing `release_booking_hold` and `reconcileExpiredHolds` free the dates of declined, lapsed and unpaid requests; a booking with no payment row is released without asking a payment provider.

- [ ] **Step 1: Write the failing tests**

```ts
it('holds the dates for a request without any payment', async () => {
  const r = await request(requestCar, at(20), at(22), 'a@example.test', renterA);
  const b = await one('select status, approval_status, payment_status from bookings where id = $1', [r.booking_id]);
  expect(b).toEqual({ status: 'pending_payment', approval_status: 'pending', payment_status: 'unpaid' });
  await expect(request(requestCar, at(21), at(23), 'b@example.test', renterB)).rejects.toThrow(/UNAVAILABLE/);
});
it('refuses an instant hold on a request car and a request on an instant car', async () => {
  await expect(hold(requestCar, at(30), at(31))).rejects.toThrow(/REQUEST_ONLY/);
  await expect(request(listedCar, at(30), at(31))).rejects.toThrow(/INSTANT_ONLY/);
});
it('gives the renter a payment window when the host accepts, once', async () => {
  expect((await one('select public.respond_to_request($1, true, $2) as r', [r.booking_id, hostUser])).r).toBe('accepted');
  expect((await one('select public.respond_to_request($1, true, $2) as r', [r.booking_id, hostUser])).r).toBe('too_late');
  const b = await one('select approval_status, pay_by > now() as open, hold_expires_at = pay_by as same from bookings where id = $1', [r.booking_id]);
  expect(b).toEqual({ approval_status: 'accepted', open: true, same: true });
});
it('lapses an unanswered request and refuses a late answer', async () => {
  await db.query("update bookings set host_respond_by = now() - interval '1 minute' where id = $1", [late.booking_id]);
  expect((await one('select public.lapse_requests() as n')).n).toBe(1);
  expect((await one('select public.respond_to_request($1, true, $2) as r', [late.booking_id, hostUser])).r).toBe('too_late');
});
```

- [ ] **Step 2: Run; confirm failure; write the migration; run `pnpm test`**
- [ ] **Step 3: Commit: "Add request-first booking to the database"**

---

### Task 8: Request-first booking on the site

**Files:**
- Create: `src/lib/requests.ts`
- Modify: `src/lib/payments.ts`, `src/lib/host/listings.ts`, `car-form.ts`, `src/app/host/cars/[id]/CarForm.tsx`, `src/app/(site)/cars/[id]/page.tsx`, `src/app/(site)/book/page.tsx`, `actions.ts`, `CheckoutForm.tsx`, `src/app/(site)/bookings/[id]/page.tsx`, `actions.ts`, `src/app/host/bookings/page.tsx`, `src/app/host/bookings/[id]/page.tsx`, `actions.ts`, `src/app/api/cron/tick/route.ts`, `src/lib/email/templates.ts`
- Test: `tests/e2e/booking-rules.spec.ts`

**Interfaces:**
- Consumes: Task 7.
- Produces, `src/lib/requests.ts`: `sendRequest(input): Promise<CheckoutState>` (the request counterpart of `startCheckout`, with no payment); `answerRequest(bookingId: string, accept: boolean, actor): Promise<FormState>`; `payForAcceptedRequest(bookingId: string, user: SessionUser): Promise<string>` (creates the checkout for the existing booking and returns its URL; refused unless `approval_status = 'accepted'` and `pay_by` is in the future; the payment session never outlives `pay_by`).
- Produces: the car form has "Cara tempahan / How bookings are taken": "terus / instant" or "minta dahulu / request first" (not a reviewed field).
- Produces, renter: on a request car the quote page's button is "Hantar permintaan / Send request" and explains that nothing is charged until the host accepts. The booking page shows the request's state, the time left, and "Bayar sekarang / Pay now" once accepted.
- Produces, host: the bookings list shows requests waiting first, with the time left; the booking page has accept and decline.
- Produces: the cron calls `lapse_requests` every tick.
- Produces, templates: `host_request_received`, `request_accepted`, `request_declined`, `request_lapsed`, `host_request_lapsed`.

- [ ] **Step 1: Write the e2e test**: "a renter requests a request-first car, the host accepts, the renter pays, and the booking is confirmed; a second request is declined and its dates are free again".
- [ ] **Step 2: Implement; run the full checks and `pnpm test:local`**
- [ ] **Step 3: Commit: "Let hosts take bookings by request, with payment only after they accept"**

---

### Task 9: Hosts decide date changes

**Files:**
- Modify: `src/app/(site)/bookings/[id]/RequestForms.tsx`, `actions.ts`, `src/app/host/bookings/[id]/page.tsx`, `actions.ts`, `src/app/admin/bookings/[id]/actions.ts`, `src/lib/email/templates.ts`
- Test: `tests/unit/core.test.ts`, `tests/e2e/booking-rules.spec.ts`

**Interfaces:**
- Produces: `submitRequest` accepts only `date_change`, and refuses a change whose number of rental days differs from the booking's, with the message "Tukar tarikh hanya untuk bilangan hari yang sama. Untuk tempoh lain, batalkan dan tempah semula. / Dates can only be changed to the same number of days. For a different length, cancel and book again." The request is emailed to `'host'`.
- Produces: `decideDateChangeAction(_prev, form)` for the host of the car (and admins): approve runs the same conflict check, `move_booking` on the same car and `ensureAgreementCurrent` as the admin action does today; decline needs a reason. The existing admin `decideRequestAction` keeps working for requests made before this release.

- [ ] **Step 1: Write the failing unit test** for the same-number-of-days rule (`rentalDays` of the old and new periods).
- [ ] **Step 2: Implement; add the e2e test "a host approves a date change of the same length and the calendar moves"; run the full checks and `pnpm test:local`**
- [ ] **Step 3: Commit: "Let the car's host decide date changes of the same length"**

---

### Task 10: Fixes before community bookings open

**Files:**
- Create: `supabase/migrations/20261205000400_handover_notes.sql`
- Modify: as named in each item below; `docs/superpowers/plans/2026-12-03-marketplace-stage-1-follow-ups.md` (strike what is done)

Each item is from the stage 1 follow-ups. Give each its own commit with its test.

- [ ] **Host notes that renters can read.** New table `handover_notes(id, booking_id → bookings, kind check (kind in ('refused','problem')), note text not null, created_by, created_at)`, readable by admins and the host who owns the booking, never by the renter. `refuseHandover` and the return's problem note write there; `bookings.handover_refused_note` and `handovers.problem_note` are no longer written, and existing values are copied over and blanked with an `update`. Database test: the renter of the booking reads no row.
- [ ] **Photo metadata.** `stripImageMetadata` also drops JPEG APP11 segments, the PNG `caBX` chunk and WebP chunks named `C2PA`. Unit test with a fixture for each.
- [ ] **Changes to a listed car that skip review.** When a host changes the photos or either description of a listed car, queue `admin_listing_changed` (once per car per hour) with what changed. The car stays listed.
- [ ] **Host applications.** Move `hosts.updated_at` forward before a new document row is inserted; check the error when superseding the previous document; `saveHostDetailsAction` reports an error when no row was updated; editing a waiting application keeps its `terms_accepted_at`; approval is refused when the postcode is no longer on the allowed list.
- [ ] **Suspending a car** emails the host (`listing_suspended`, with the reason).
- [ ] **Home search** no longer shows the business's pickup area as the location for every car.
- [ ] **Host booking email** names the car's registration number as well as the car type.
- [ ] **Cleanup script** deletes only `kind = 'block'` occupancy rows on test hosts' cars.
- [ ] **Agreement page** reads the current agreement afresh after creating it, as the booking page does.
- [ ] **Driver review**: a failed rollback of the decision row is reported to the admin. **`claimBookings`** tries each claimed booking, not only the first. **Document upload** withdraws the approval before storing the new file.
- [ ] Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build && pnpm test:local`.

---

### Task 11: The opening checklist

**Files:**
- Modify: `src/lib/settings.ts`, `src/lib/launch.ts`, `src/app/admin/page.tsx`, `src/app/admin/settings/page.tsx`, `README.md`, `tests/unit/admin-overview.test.ts`
- Test: `tests/e2e/booking-rules.spec.ts`

**Interfaces:**
- Produces, community launch items (they gate switching `community_bookings_enabled` on, never the business's own bookings), added to `limits` and `host_terms`:
  - `agreement_host`: a published agreement in both languages that contains `{{host_name}}` and `{{total_paid}}`.
  - `fees`: `renter_fee_pct` and `host_commission_pct` have been saved at least once by an admin (a new boolean setting `fees_confirmed`).
  - `presets`: `cancellation_presets` passes `validatePresets`.
- Produces, README: a section "Membuka tempahan komuniti / Opening community bookings" with the checklist, what each preset means, how refunds and payouts are paid by hand, and what the cron enforces by itself.

- [ ] **Step 1: Write the failing unit test**: `communityReady` is false until all five items are done.
- [ ] **Step 2: Write the end-to-end test** "a community booking from request to payout": request, accept, pay, verify, sign, pickup, return, deposit released, earning recorded, payout recorded.
- [ ] **Step 3: Implement; run `pnpm test && pnpm typecheck && pnpm lint && pnpm build && pnpm stack:reset && pnpm test:local`**
- [ ] **Step 4: Commit: "Add the checklist for opening community bookings"**

---

## After the last task

- [ ] Check every new migration against the connector rule; move anything unavoidable to `supabase/manual/` with a note in the README.
- [ ] Deploy as in plan 2A: migrations, verification against a reference, then the image.
- [ ] Owner's to-do: complete the opening checklist in Admin > Today, then switch community bookings on in Admin > Settings. Before that: confirm the hire-and-drive permit and insurance position, as listed in the spec.
