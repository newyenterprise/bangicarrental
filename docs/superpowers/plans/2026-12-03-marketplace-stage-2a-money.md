# Marketplace Stage 2A: Money Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every booking charges the rental, a service fee and the deposit in one online payment; the platform knows what each host has earned and has been paid; refunds that need a bank transfer wait in a queue.

**Architecture:** The quote computes every amount in SQL and the booking stores them, so the price shown is the price charged. The deposit rides in the same payment and is returned as a refund with its own purpose. Host earnings are rows in a ledger, written when a car is returned and stamped when a payout is recorded. Nothing is deleted from money tables.

**Tech Stack:** Next.js 16.4.6, React 19, Supabase (Postgres, Auth, Storage), Billplz and Stripe, zod, vitest with PGlite, Playwright, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-03-community-marketplace-design.md` (stage 2, first half). Stage 1 follow-ups: `docs/superpowers/plans/2026-12-03-marketplace-stage-1-follow-ups.md`.

## Global Constraints

- Read the relevant guide in `node_modules/next/dist/docs/` before writing any Next.js code (`AGENTS.md`).
- Work on a branch named `marketplace-stage-2a`.
- Every screen string and email exists in Malay and English.
- Times are Asia/Kuala_Lumpur (`src/lib/time.ts`). Money is integer sen (`src/lib/money.ts`). A percentage of an amount is rounded to the nearest sen with `round()`.
- Writes use `createServiceClient()` after an explicit permission check. Every action calls `audit()`. Never write bank account numbers or ID numbers to the audit log, emails or logs.
- Host pages read bookings and drivers only through the views `host_bookings` and `host_booking_drivers` with `createUserClient()`.
- Migrations are new files in `supabase/migrations/`, numbered from `20261204000100`. Never edit a migration that has been applied to production (everything up to `20261203000900`).
- Production migrations go through a connector that refuses `DROP FUNCTION`, `DROP CONSTRAINT`, `DROP INDEX` and any `DELETE`, even inside a function body. So:
  - never change a function's argument list; add a new function with a new name and leave the old one;
  - never alter an existing check constraint; add a new column with its own check;
  - no SQL function in this plan deletes rows; use a status or a timestamp;
  - a view gains columns only at the end, with `create or replace view`.
- New SQL functions are executable by `service_role` only unless the task names other roles. New tables revoke all from `anon, authenticated` before granting `select`.
- Commands: `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm build`. Integration and browser tests run only against the local stack from Task 1, never against the remote project.
- Commit messages: one plain sentence in the repository's style.

## Deferred to plan 2B

Cancellation presets, self-service cancelling, host cancellation and penalties, no-shows, cancelling at the verification deadline, request-first booking, date changes decided by hosts, and the fixes needed before community bookings open.

## Review Focus

1. A renter opens the quote, the admin changes the fee percentage, then the renter pays: the booking keeps the amounts shown on the quote, and the payment check uses them. (Task 2)
2. A payment arrives for the old amount on a booking created before this release: it is still confirmed. (Task 3)
3. A deposit refund and a rental refund on the same booking: neither can exceed its own part of the payment, and together they cannot exceed what was paid. (Task 5)
4. A payout is recorded twice for the same host by a double click: one payout row, entries stamped once. (Task 8)
5. A Billplz renter never enters bank details: the deposit refund stays pending and visible to the admin, and is never marked paid by itself. (Task 6)

## File Structure

| File | Responsibility |
|---|---|
| `supabase/config.toml`, `scripts/local-stack.mjs`, `.env.rehearsal.example` | Local Supabase stack for integration and browser tests |
| `supabase/migrations/20261204000100_fees.sql` | Fee settings, booking money columns, `quote_vehicle` and `create_vehicle_hold` with fees |
| `supabase/migrations/20261204000200_charge_total.sql` | `record_payment_success` checks the total and records the deposit |
| `supabase/migrations/20261204000300_refund_purposes.sql` | Refund purpose, transfer details, renter bank details, `request_booking_refund`, `complete_manual_refund` |
| `supabase/migrations/20261204000400_deposit_release.sql` | Deposit release time and hold |
| `supabase/migrations/20261204000500_host_ledger.sql` | `host_ledger`, `host_payouts`, `record_host_earning`, `record_host_payout`, view columns |
| `supabase/migrations/20261204000600_agreement_money_drafts.sql` | Agreement drafts with the online deposit wording |
| `src/lib/pricing.ts` | Pure money rules mirrored from SQL, for display and tests |
| `src/lib/refunds.ts` | Refund issuing with purposes, the manual queue |
| `src/lib/deposit.ts` | Deposit release, hold and award |
| `src/lib/host/ledger.ts` | Ledger reads, payout recording |
| `src/app/admin/refunds/**`, `src/app/admin/payouts/**` | Admin queues |
| `src/app/host/earnings/**` | Host statement |
| `src/app/(site)/account/bank/**` | Renter's bank details for refunds |
| `tests/db/money.test.ts`, `tests/unit/pricing.test.ts`, `tests/e2e/money.spec.ts` | Tests |

Modified: `src/lib/payments.ts`, `src/lib/types.ts`, `src/lib/email/templates.ts`, `src/lib/handover.ts`, `src/lib/agreements.ts`, `src/lib/settings.ts`, `src/app/(site)/book/**`, `src/app/(site)/cars/[id]/page.tsx`, `src/app/(site)/bookings/[id]/page.tsx`, `src/app/admin/bookings/[id]/**`, `src/app/admin/settings/**`, `src/app/admin/page.tsx`, `src/app/host/bookings/[id]/page.tsx`, `src/app/api/cron/tick/route.ts`, `scripts/cleanup-test-data.mjs`, `README.md`, existing tests that assert the amount paid.

---

### Task 1: A local Supabase stack for tests

**Files:**
- Create: `supabase/config.toml` (from `supabase init`; site URL `http://localhost:3100`, OTP length 6, email confirmations off)
- Create: `scripts/local-stack.mjs`, `.env.rehearsal.example`
- Modify: `package.json`, `playwright.config.ts`, `tests/integration/supabase.test.ts`, `.gitignore`, `README.md`

**Interfaces:**
- Produces, scripts in `package.json`:
  - `stack:start`: starts the local stack (`supabase start -x studio,imgproxy,logflare,vector,edge-runtime,realtime,supavisor,postgres-meta`), then writes `.env.rehearsal` (git-ignored) with `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` from `supabase status -o env`, `APP_URL=http://localhost:3100`, `E2E_BASE_URL=http://localhost:3100`, dummy Billplz sandbox keys, `EMAIL_DELIVERY=log` and a fixed `CRON_SECRET`. It never prints key values.
  - `stack:reset`: `supabase db reset`.
  - `stack:stop`: `supabase stop --no-backup`.
  - `test:local`: runs the integration test and the Playwright suite with `.env.rehearsal`, starting `next dev -p 3100` itself.
- Produces: `playwright.config.ts` and the integration test read `ENV_FILE` (default `.env.local`) for their settings. `test:local` sets `ENV_FILE=.env.rehearsal`.
- Produces: `test:local` refuses to run when `SUPABASE_URL` in the chosen file is not a `localhost` or `127.0.0.1` address.

- [ ] **Step 1: Write a unit test for the guard** in `tests/unit/local-stack.test.ts`: `isLocalSupabaseUrl('http://127.0.0.1:54321')` and `'http://localhost:54321'` are true; `'https://abc.supabase.co'` and `''` are false. Put the function in `scripts/local-stack.mjs` as a named export.
- [ ] **Step 2: Run it; confirm failure; implement the script and the four package scripts**
- [ ] **Step 3: Run `pnpm stack:start`, then `pnpm test:local`.** Expected: integration 5 passed; Playwright 42 passed, 6 skipped. Then `pnpm cleanup:test-data` with `ENV_FILE=.env.rehearsal` leaves no test data. Then `pnpm stack:stop`.
- [ ] **Step 4: Document the four commands in the README's test section**
- [ ] **Step 5: Run `pnpm test && pnpm typecheck && pnpm lint`; commit: "Add a local Supabase stack for integration and browser tests"**

---

### Task 2: Fees in the quote and on the booking

**Files:**
- Create: `supabase/migrations/20261204000100_fees.sql`, `tests/db/money.test.ts`, `src/lib/pricing.ts`, `tests/unit/pricing.test.ts`
- Modify: `src/lib/types.ts`

**Interfaces:**
- Produces, settings (`app_settings`): `renter_fee_pct numeric(5,2) not null default 5` (0 to 30), `host_commission_pct numeric(5,2) not null default 10` (0 to 50), `deposit_release_hours int not null default 48` (0 to 720).
- Produces, columns on `bookings`: `service_fee_pct numeric(5,2) not null default 0`, `service_fee_sen int not null default 0`, `commission_pct numeric(5,2) not null default 0`, `commission_sen int not null default 0`, `host_earnings_sen int not null default 0`, `total_sen int not null default 0`, `deposit_online boolean not null default false`. Each amount has a `>= 0` check.
- Produces, backfill: for every existing booking `total_sen = rental_total_sen` and `host_earnings_sen = rental_total_sen`; the other new columns keep their defaults.
- Produces, `quote_vehicle` (same signature, replaced in place) returns these extra keys: `service_fee_pct`, `service_fee_sen`, `commission_pct`, `commission_sen`, `host_earnings_sen`, `deposit_online` (always `true`), `total_sen`. Rules:
  - `service_fee_sen = round(rental_total_sen * renter_fee_pct / 100)`
  - `commission_pct = coalesce(host.commission_pct, settings.host_commission_pct)`
  - `commission_sen = round(rental_total_sen * commission_pct / 100)`
  - `host_earnings_sen = rental_total_sen - commission_sen`
  - `total_sen = rental_total_sen + service_fee_sen + deposit_sen`
- Produces, `create_vehicle_hold` (same signature, replaced in place) writes the seven new columns from the quote, and sets `deposit_status` to `'due'` when `deposit_sen > 0`, else `'not_required'`, as today.
- Produces, `src/lib/pricing.ts`: `pct(amountSen: number, percent: number): number` (same rounding as SQL), `priceBreakdown(q: Quote): { rental: number; serviceFee: number; deposit: number; total: number }`.
- Produces, types: `Quote` and `Booking` gain the seven fields; `Settings` gains the three settings.

- [ ] **Step 1: Write the failing database tests**

```ts
it('adds the service fee and the deposit to the total, and works out the host share', async () => {
  // listedCar: 12000 sen a day, 20000 deposit, community host with no rate of its own
  const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(5)])).q;
  expect(q).toMatchObject({ rental_total_sen: 24000, service_fee_pct: 5, service_fee_sen: 1200, commission_pct: 10, commission_sen: 2400, host_earnings_sen: 21600, deposit_sen: 20000, total_sen: 45200, deposit_online: true });
});
it('charges the business host no commission but still charges the renter the service fee', async () => {
  const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [serenaUnit, at(3), at(4)])).q;
  expect(q).toMatchObject({ rental_total_sen: 35000, service_fee_sen: 1750, commission_sen: 0, host_earnings_sen: 35000, total_sen: 86750 });
});
it('uses a host\'s own commission rate when it has one', async () => {
  await db.query('update hosts set commission_pct = 15 where id = $1', [hostA]);
  const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(5)])).q;
  expect(q).toMatchObject({ commission_pct: 15, commission_sen: 3600, host_earnings_sen: 20400 });
});
it('rounds a fee to the nearest sen', async () => {
  await db.query('update vehicles set daily_rate_sen = 12345 where id = $1', [listedCar]); // 5% = 617.25
  const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(4)])).q;
  expect(q.service_fee_sen).toBe(617);
});
it('stores the quoted amounts on the booking, and later changes to the settings do not touch it', async () => {
  const h = await hold(listedCar, at(8), at(10));
  await db.query('update app_settings set renter_fee_pct = 9, host_commission_pct = 20');
  const b = await one('select service_fee_sen, commission_sen, host_earnings_sen, total_sen, deposit_online from bookings where id = $1', [h.booking_id]);
  expect(b).toEqual({ service_fee_sen: 1200, commission_sen: 2400, host_earnings_sen: 21600, total_sen: 45200, deposit_online: true });
});
```

- [ ] **Step 2: Write the failing unit tests for `pct` (617.25 → 617, 617.5 → 618, 0% → 0) and `priceBreakdown`**
- [ ] **Step 3: Run both; confirm failure; write the migration and `pricing.ts`; update the types**
- [ ] **Step 4: Run `pnpm test && pnpm typecheck`; fix any existing test that compared a whole quote object**
- [ ] **Step 5: Commit: "Quote the service fee, the commission and the total for every booking"**

---

### Task 3: Charge the total and record the deposit

**Files:**
- Create: `supabase/migrations/20261204000200_charge_total.sql`
- Modify: `tests/db/money.test.ts`, `tests/db/rules.test.ts`, `tests/db/drivers.test.ts` (their `paid` helpers pass the total)

**Interfaces:**
- Consumes: `bookings.total_sen`, `deposit_online`, `deposit_sen` (Task 2).
- Produces, `record_payment_success` (same signature, replaced in place): the amount check becomes `p_amount_sen <> v_booking.total_sen`. On success, when `deposit_online` and `deposit_sen > 0`, it inserts one `deposit_transactions` row (`kind 'collected'`, `amount_sen = deposit_sen`, `method 'online'`, `idempotency_key 'deposit-online:' || booking id`, `on conflict do nothing`) and sets `deposit_status = 'collected'`. Everything else is unchanged.

- [ ] **Step 1: Write the failing tests**

```ts
it('confirms only when the amount paid is the total, and marks the deposit collected', async () => {
  const h = await hold(listedCar, at(12), at(14)); // total 45200
  expect(await pay(h, 24000)).toBe('needs_attention'); // the rental alone is not enough
  const h2 = await hold(listedCar, at(16), at(18));
  expect(await pay(h2, 45200)).toBe('paid');
  const b = await one('select deposit_status, payment_status from bookings where id = $1', [h2.booking_id]);
  expect(b).toEqual({ deposit_status: 'collected', payment_status: 'paid' });
  const d = await db.query("select kind, amount_sen, method from deposit_transactions where booking_id = $1", [h2.booking_id]);
  expect(d.rows).toEqual([{ kind: 'collected', amount_sen: 20000, method: 'online' }]);
});
it('records the deposit once when the payment is replayed', async () => {
  expect(await pay(h2, 45200)).toBe('already_paid');
  expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [h2.booking_id])).rows).toHaveLength(1);
});
it('still confirms a booking made before this release for its rental amount', async () => {
  // oldBooking: pending_payment, total_sen = rental_total_sen = 35000, deposit_online false, deposit_sen 50000
  expect(await pay(oldBooking, 35000)).toBe('paid');
  expect((await one('select deposit_status from bookings where id = $1', [oldBooking.booking_id])).deposit_status).toBe('due');
});
```

- [ ] **Step 2: Run; confirm failure; write the migration**
- [ ] **Step 3: Update the other test files' payment helpers to pass `total_sen`; run `pnpm test`; all pass**
- [ ] **Step 4: Commit: "Confirm a payment against the booking total and record the online deposit"**

---

### Task 4: Checkout and the price shown

**Files:**
- Modify: `src/lib/payments.ts` (`createCheckoutSession`, the Billplz checkout, `CheckoutInput`), `src/app/(site)/book/actions.ts`, `src/app/(site)/book/page.tsx`, `src/app/(site)/book/CheckoutForm.tsx`, `src/app/(site)/cars/[id]/page.tsx`, `src/app/(site)/bookings/[id]/page.tsx`, `src/app/admin/bookings/[id]/page.tsx`, `src/app/admin/bookings/page.tsx`, `src/app/admin/page.tsx`, `src/lib/email/templates.ts`, `src/lib/i18n/ms.ts`, `en.ts`
- Test: `tests/unit/core.test.ts`, `tests/e2e/public.spec.ts`, `tests/e2e/journey.spec.ts`, `tests/integration/supabase.test.ts`

**Interfaces:**
- Consumes: `priceBreakdown` (Task 2).
- Produces: both providers charge `booking.total_sen`. Stripe gets three line items (rental, service fee, refundable deposit; an item with amount 0 is left out). The Billplz description is "`{reference} · {car} · {period}`" as today, with the amount `total_sen`. The `payments` row's `amount_sen` is `total_sen`.
- Produces, the quote page and the renter's booking page show four lines: rental (`{days} × {rate}`), service fee (`{pct}%`), refundable deposit, and "Bayar sekarang / Pay now" with the total. The old "pay at pickup" wording for the deposit is removed for new bookings. A booking with `deposit_online = false` keeps today's wording.
- Produces, the car page shows under the daily rate: "+ {pct}% caj perkhidmatan · deposit {amount} dibayar semasa tempahan dan dipulangkan selepas pemulangan / + {pct}% service fee · {amount} deposit paid at booking and returned after the car is returned".
- Produces, emails `payment_confirmed` and `admin_booking_paid` list the same lines and the total paid.
- Produces, admin lists and the booking page show `total_sen` as "paid" and keep `rental_total_sen` labelled "Sewa / Rental".

- [ ] **Step 1: Update the unit test for `payment_confirmed`** to expect the service fee line, the deposit line and the total in both languages.
- [ ] **Step 2: Update `tests/e2e/public.spec.ts` "an itemised quote"** to expect `RM350.00`, the service fee `RM17.50`, the deposit `RM500.00` and pay-now `RM867.50` for one day of the Serena; update `journey.spec.ts` and the integration test to pay the total.
- [ ] **Step 3: Change `payments.ts`, checkout, the pages and the templates**
- [ ] **Step 4: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build`, then `pnpm stack:start && pnpm stack:reset && pnpm test:local`; all pass**
- [ ] **Step 5: Commit: "Charge the rental, service fee and deposit in one payment and show each line"**

---

### Task 5: Refund purposes and bank details

**Files:**
- Create: `supabase/migrations/20261204000300_refund_purposes.sql`, `src/lib/refunds.ts`
- Modify: `src/lib/payments.ts` (`issueRefund` moves to `refunds.ts`; re-export removed), `src/app/admin/bookings/[id]/actions.ts`, `tests/db/money.test.ts`, `tests/unit/` (new `refunds.test.ts`)

**Interfaces:**
- Produces, columns on `refunds`: `purpose text not null default 'rental' check (purpose in ('rental','service_fee','deposit'))`, `transfer_reference text`, `completed_by uuid`, `completed_at timestamptz`.
- Produces, table `renter_bank_details(user_id uuid primary key → auth.users on delete cascade, bank_name text not null, account_name text not null, account_no text not null, updated_at timestamptz)`. Readable by its owner and admins.
- Produces, functions:
  - `request_booking_refund(p_booking_id uuid, p_purpose text, p_amount_sen int, p_reason text, p_idempotency_key text, p_actor uuid) returns jsonb`: same result shape as `request_refund`. Caps, counting refunds that are not `failed`: `rental` ≤ `rental_total_sen`; `service_fee` ≤ `service_fee_sen`; `deposit` ≤ `deposit_sen` minus deposit deductions. Raises `EXCEEDS_PAID` beyond a cap, `NOT_ONLINE_DEPOSIT` for a deposit refund on a booking with `deposit_online = false`, plus the errors `request_refund` raises.
  - `complete_manual_refund(p_refund_id uuid, p_reference text, p_actor uuid) returns text`: `'completed'`, or `'duplicate'` when already succeeded. Requires a non-empty reference (`REFERENCE_REQUIRED`). Sets `status 'succeeded'`, the reference, `completed_by`, `completed_at`; for purpose `deposit` it also records a `deposit_transactions` row `kind 'returned'` (idempotent on the refund id) and sets `deposit_status 'settled'` when nothing of the deposit is left; then syncs totals.
  - `sync_refund_totals` (same signature, replaced in place): `refunded_sen` is the sum of succeeded `rental` and `service_fee` refunds. `payment_status` is `'refunded'` when that sum equals `rental_total_sen + service_fee_sen`, `'partially_refunded'` when it is above zero, otherwise unchanged. Deposit refunds never change `payment_status`.
- Produces, `src/lib/refunds.ts`:
  - `issueRefund(input: { bookingId: string; purpose: 'rental' | 'service_fee' | 'deposit'; amountSen: number; reason: string; idempotencyKey: string; actor: SessionUser | null }): Promise<RefundResult>`. Stripe: refunded through the API as today, and a deposit refund also records the `returned` deposit transaction. Billplz and manual payments: the refund stays `pending`; `admin_refund_pending` and `refund_bank_details_needed` are queued (the second only when the renter has no bank details).
  - `refundable(booking, refunds, deposits): { rental: number; serviceFee: number; deposit: number }` (pure).
- Produces: the admin `refundAction` gains a `purpose` field and uses the new function. `request_refund` stays in the database, unused.

- [ ] **Step 1: Write the failing database tests**

```ts
it('caps each kind of refund at its own part of the payment', async () => {
  // paidBooking: rental 24000, service fee 1200, deposit 20000, all paid online
  await expect(refund(paidBooking, 'rental', 24001)).rejects.toThrow(/EXCEEDS_PAID/);
  await expect(refund(paidBooking, 'service_fee', 1201)).rejects.toThrow(/EXCEEDS_PAID/);
  await expect(refund(paidBooking, 'deposit', 20001)).rejects.toThrow(/EXCEEDS_PAID/);
  await refund(paidBooking, 'deposit', 20000, 'k1');
  await expect(refund(paidBooking, 'deposit', 1, 'k2')).rejects.toThrow(/EXCEEDS_PAID/);
});
it('returning the deposit does not mark the rental as refunded', async () => {
  await db.query("select public.complete_manual_refund($1, 'TRX-1', $2)", [depositRefundId, admin]);
  const b = await one('select payment_status, refunded_sen, deposit_status from bookings where id = $1', [paidBooking]);
  expect(b).toEqual({ payment_status: 'paid', refunded_sen: 0, deposit_status: 'settled' });
});
it('completes a manual refund once and needs a reference', async () => {
  await expect(db.query("select public.complete_manual_refund($1, '  ', $2)", [rentalRefundId, admin])).rejects.toThrow(/REFERENCE_REQUIRED/);
  expect((await one("select public.complete_manual_refund($1, 'TRX-2', $2) as r", [rentalRefundId, admin])).r).toBe('completed');
  expect((await one("select public.complete_manual_refund($1, 'TRX-2', $2) as r", [rentalRefundId, admin])).r).toBe('duplicate');
});
it('refuses a deposit refund on a booking whose deposit was taken at pickup', async () => {
  await expect(refund(oldPaidBooking, 'deposit', 100)).rejects.toThrow(/NOT_ONLINE_DEPOSIT/);
});
it('lets a renter read only their own bank details', async () => {
  const r = await asUser(db, renterA, () => db.query('select user_id from renter_bank_details'));
  expect(r.rows.map((x) => x.user_id)).toEqual([renterA]);
});
```

- [ ] **Step 2: Write unit tests for `refundable`** with a booking that has one succeeded rental refund, one pending deposit refund and one deduction.
- [ ] **Step 3: Run; confirm failure; write the migration and `refunds.ts`; move the admin action**
- [ ] **Step 4: Run `pnpm test && pnpm typecheck && pnpm lint`; all pass**
- [ ] **Step 5: Commit: "Give refunds a purpose and hold bank-transfer refunds until they are paid"**

---

### Task 6: The refund queue and the renter's bank details

**Files:**
- Create: `src/app/admin/refunds/page.tsx`, `src/app/admin/refunds/actions.ts`, `src/app/(site)/account/bank/page.tsx`, `src/app/(site)/account/bank/actions.ts`
- Modify: `src/components/admin/AdminNav.tsx`, `src/app/admin/page.tsx` (count of waiting refunds), `src/app/(site)/bookings/[id]/page.tsx`, `src/app/(site)/account/page.tsx`, `src/lib/email/templates.ts`
- Test: `tests/unit/` (schema test), `tests/e2e/money.spec.ts`

**Interfaces:**
- Consumes: `complete_manual_refund`, `renter_bank_details`, `issueRefund` (Task 5).
- Produces, actions:
  - `saveBankDetailsAction(_prev, form)`: the signed-in renter saves `bank_name`, `account_name`, `account_no` (digits only, 6 to 20). Audited without the values.
  - `completeRefundAction(_prev, form)`: admin only; `refund_id`, `reference`; calls `complete_manual_refund`; queues `refund_issued` to the renter.
- Produces, `/admin/refunds`: every `pending` refund with booking reference, purpose, amount, reason, the renter's bank details (or "belum diberikan / not given yet"), and the form to mark it paid. The bank account number is shown here and nowhere else in the admin area.
- Produces, the renter's booking page: for each pending refund, a notice "Bayaran balik {amount} sedang menunggu pemindahan bank / A refund of {amount} is waiting for a bank transfer", with a link to `/account/bank` when no details are saved.
- Produces, templates: `refund_bank_details_needed` (to the renter, links to `/account/bank`), `admin_refund_pending` (to `'admin'`). `refund_issued` names the purpose.

- [ ] **Step 1: Write the e2e test** "a Billplz deposit refund waits for bank details, the renter adds them, the admin marks it paid" in `tests/e2e/money.spec.ts`.
- [ ] **Step 2: Build the two pages and actions, the notices and the templates**
- [ ] **Step 3: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build && pnpm test:local`; all pass**
- [ ] **Step 4: Commit: "Add the refund queue and renters' bank details for refunds"**

---

### Task 7: Returning the deposit after the car comes back

**Files:**
- Create: `supabase/migrations/20261204000400_deposit_release.sql`, `src/lib/deposit.ts`
- Modify: `src/lib/handover.ts` (`confirmHandover` for a return), `src/app/api/cron/tick/route.ts`, `src/app/admin/bookings/[id]/actions.ts`, `page.tsx`, `tests/db/money.test.ts`, `tests/unit/` (new `deposit.test.ts`)

**Interfaces:**
- Consumes: `issueRefund` with purpose `deposit` (Task 5), `app_settings.deposit_release_hours` (Task 2), `handovers.problem` (stage 1).
- Produces, columns on `bookings`: `deposit_release_at timestamptz`, `deposit_hold boolean not null default false`, `deposit_hold_reason text`.
- Produces, `src/lib/deposit.ts`:
  - `scheduleDepositRelease(bookingId: string, problem: boolean): Promise<void>`: called when a return is confirmed on a booking with an online deposit. With a problem: `deposit_hold = true`, reason from the handover's `problem_note`, and `admin_return_problem` is queued as today. Without: `deposit_release_at = now + deposit_release_hours`.
  - `releaseDueDeposits(): Promise<number>`: for bookings with `deposit_online`, `deposit_status = 'collected'`, `deposit_hold = false` and `deposit_release_at <= now`, issues a deposit refund for what is left (`refundable(...).deposit`) with idempotency key `deposit-release:{bookingId}`. One booking's failure does not stop the others.
  - `depositLeft(depositSen: number, deductions: number, returned: number, pendingRefunds: number): number` (pure).
- Produces, admin actions on the booking page: `holdDepositAction` (reason required), `releaseDepositAction` (clears the hold and releases now), and the existing `depositAction` keeps recording deductions for both kinds of booking. For an online deposit the "collected" and "returned" choices are hidden.
- Produces, the cron runs `releaseDueDeposits` every tick, wrapped like the other steps.

- [ ] **Step 1: Write the failing unit tests for `depositLeft`**: 50000 with a 12000 deduction leaves 38000; with a 38000 pending refund it leaves 0; never below 0.
- [ ] **Step 2: Write the failing database test** that the new columns exist with their defaults and that a deduction lowers the deposit refund cap from Task 5.
- [ ] **Step 3: Implement; add to `tests/e2e/money.spec.ts`: "a return with no problem releases the deposit after the waiting time; a return with a problem holds it until the admin releases it, less a deduction"** (set `deposit_release_hours` to 0 with the service client for the test).
- [ ] **Step 4: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build && pnpm test:local`; all pass**
- [ ] **Step 5: Commit: "Return the online deposit after the car is back, unless a problem was flagged"**

---

### Task 8: The host ledger and payouts

**Files:**
- Create: `supabase/migrations/20261204000500_host_ledger.sql`, `src/lib/host/ledger.ts`, `src/app/admin/payouts/page.tsx`, `src/app/admin/payouts/actions.ts`, `src/app/host/earnings/page.tsx`
- Modify: `src/lib/handover.ts` (a confirmed return records the earning), `src/lib/deposit.ts` (a deduction can be awarded to the host), `src/app/admin/bookings/[id]/page.tsx`, `actions.ts`, `src/app/host/layout.tsx`, `src/app/host/bookings/[id]/page.tsx`, `src/components/admin/AdminNav.tsx`, `src/lib/email/templates.ts`, `src/lib/types.ts`, `tests/db/money.test.ts`, `tests/db/listings.test.ts` (view column list)

**Interfaces:**
- Produces, tables:
  - `host_payouts(id, host_id → hosts, amount_sen int, reference text not null, note text, paid_by uuid, paid_at timestamptz default now())`.
  - `host_ledger(id, host_id → hosts, booking_id → bookings null, kind text check (kind in ('earning','deposit_award','penalty','adjustment')), amount_sen int not null, payable_at timestamptz not null default now(), payout_id → host_payouts null, note text not null default '', idempotency_key text not null unique, created_by uuid, created_at)`. A positive amount is owed to the host; a negative one reduces what is owed.
  - Both readable by the host who owns the row (`host_id = my_host_id()`) and by admins.
- Produces, functions:
  - `record_host_earning(p_booking_id uuid) returns text`: `'recorded'`, `'duplicate'`, or `'skipped'` when `host_earnings_sen` is 0. Inserts `kind 'earning'`, `amount_sen = host_earnings_sen`, key `'earning:' || booking id`.
  - `record_host_ledger_entry(p_host_id uuid, p_booking_id uuid, p_kind text, p_amount_sen int, p_note text, p_idempotency_key text, p_actor uuid) returns text` for `deposit_award`, `penalty` and `adjustment` (note required).
  - `host_balance(p_host_id uuid) returns int`: the sum of entries with no payout and `payable_at <= now()`.
  - `record_host_payout(p_host_id uuid, p_reference text, p_note text, p_actor uuid) returns jsonb`: locks the host's unpaid, payable entries, refuses when their sum is not above zero (`NOTHING_TO_PAY`) or the reference is empty (`REFERENCE_REQUIRED`), inserts one `host_payouts` row for the sum and stamps those entries with it. Returns `{ payout_id, amount_sen, entries }`.
- Produces, view `host_bookings` gains at the end: `commission_sen`, `host_earnings_sen`.
- Produces, `src/lib/host/ledger.ts`: `listHostLedger(): Promise<LedgerEntry[]>` and `listHostPayouts(): Promise<HostPayout[]>` (user client), `listPayable(): Promise<{ host: Host; balanceSen: number; entries: number }[]>` (admin, excludes the business host).
- Produces, actions: `recordPayoutAction(_prev, form)` (admin; `host_id`, `reference`, `note`; a double submit returns the first payout because the second finds nothing to pay); `awardDeductionAction` (admin; on a deposit deduction, `amount` and `note`, records `deposit_award` with key `'award:' || deposit transaction id`).
- Produces, pages: `/admin/payouts` lists hosts with a balance above zero, their bank details and the form; below it, past payouts. `/host/earnings` shows the balance, entries not yet paid, and each payout with its entries. The host booking page shows rental, commission and "pendapatan anda / your earnings".
- Produces, template `host_payout_sent` (amount, reference, link to `/host/earnings`), in the set that may render without a booking.

- [ ] **Step 1: Write the failing database tests**

```ts
it('records one earning per returned booking', async () => {
  expect((await one('select public.record_host_earning($1) as r', [returnedBooking])).r).toBe('recorded');
  expect((await one('select public.record_host_earning($1) as r', [returnedBooking])).r).toBe('duplicate');
  expect((await one('select public.host_balance($1) as b', [hostA])).b).toBe(21600);
});
it('pays out everything payable once, and nothing the second time', async () => {
  const p = (await one<{ r: { amount_sen: number; entries: number } }>("select public.record_host_payout($1, 'TRX-9', '', $2) as r", [hostA, admin])).r;
  expect(p).toMatchObject({ amount_sen: 21600, entries: 1 });
  await expect(db.query("select public.record_host_payout($1, 'TRX-9', '', $2)", [hostA, admin])).rejects.toThrow(/NOTHING_TO_PAY/);
  expect((await one('select public.host_balance($1) as b', [hostA])).b).toBe(0);
});
it('carries a penalty forward against the next earning', async () => {
  await db.query("select public.record_host_ledger_entry($1, null, 'penalty', -5000, 'test', 'pen-1', $2)", [hostA, admin]);
  await expect(db.query("select public.record_host_payout($1, 'TRX-10', '', $2)", [hostA, admin])).rejects.toThrow(/NOTHING_TO_PAY/);
  await db.query('select public.record_host_earning($1)', [secondReturnedBooking]); // 21600
  expect((await one('select public.host_balance($1) as b', [hostA])).b).toBe(16600);
});
it('shows a host only their own ledger and payouts', async () => {
  const r = await asUser(db, userB, () => db.query('select 1 from host_ledger union all select 1 from host_payouts'));
  expect(r.rows).toHaveLength(0);
});
```

- [ ] **Step 2: Run; confirm failure; write the migration; call `record_host_earning` from `confirmHandover` when a return is confirmed**
- [ ] **Step 3: Build the admin payouts page, the host earnings page, the award action and the template**
- [ ] **Step 4: Add to `tests/e2e/money.spec.ts`: "a returned community booking shows in the host's earnings, the admin records a payout, the host sees it paid"** (switch community bookings on with the service client for the test, and off again)
- [ ] **Step 5: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build && pnpm test:local`; all pass**
- [ ] **Step 6: Commit: "Track what each host has earned and record payouts"**

---

### Task 9: Agreement wording, settings and the admin's income view

**Files:**
- Create: `supabase/migrations/20261204000600_agreement_money_drafts.sql`
- Modify: `src/lib/agreements.ts`, `src/app/admin/agreement/page.tsx`, `src/app/admin/settings/page.tsx`, `actions.ts`, `src/app/admin/page.tsx`, `scripts/cleanup-test-data.mjs`, `README.md`, `tests/db/agreement-drafts.test.ts`, `tests/unit/core.test.ts`

**Interfaces:**
- Produces, agreement placeholders: `service_fee`, `total_paid`. The details hash includes `service_fee_sen` and `total_sen` for bookings with `deposit_online`; older bookings keep their current hash.
- Produces, migration: one new DRAFT template per language at the next free version, inserted only when no template for that language contains `{{total_paid}}`. Its body is the newest host-naming draft with clause 4 listing rental, service fee and total paid, and clause 5 saying the deposit was paid online with the rental and is returned after the car is back, less any stated deductions. Carriage returns and outer blank lines are stripped as in `20261203000800`. Nothing is published.
- Produces, admin settings: `renter_fee_pct`, `host_commission_pct`, `deposit_release_hours`, with their ranges, in the hosting settings form.
- Produces, admin Today: counts for refunds waiting and hosts with a balance, each linking to its page; and "Pendapatan platform bulan ini / Platform income this month": the sum of `service_fee_sen + commission_sen` of bookings returned this month.
- Produces: the cleanup script also removes test rows from `host_ledger`, `host_payouts`, `renter_bank_details` and `refunds`, in an order the foreign keys allow.
- Produces, README: the money model in a short section (what is charged, what the host earns, when a deposit is returned, how refunds and payouts are paid by hand), the three settings, and the local-stack commands.

- [ ] **Step 1: Write the failing tests**: the two new drafts exist, are drafts, contain `{{total_paid}}` and `{{service_fee}}`, and a second run adds nothing; `renderTemplate` fills both placeholders.
- [ ] **Step 2: Implement**
- [ ] **Step 3: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build && pnpm stack:reset && pnpm test:local`; all pass**
- [ ] **Step 4: Commit: "Describe the online deposit in the agreement, add the money settings and show platform income"**

---

## After the last task

- [ ] Run everything once more: `pnpm test && pnpm typecheck && pnpm lint && pnpm build && pnpm stack:reset && pnpm test:local`, then `pnpm stack:stop`.
- [ ] Check every new migration against the connector rule: no `DROP FUNCTION`, `DROP CONSTRAINT`, `DROP INDEX` or `DELETE` anywhere, including function bodies. Anything unavoidable moves to a file in `supabase/manual/` with a note in the README.
- [ ] Deploy: apply the six migrations to production, verify them against a reference built from the repository as in stage 1, then deploy the image. Before deploying, the owner should know that from this release every new booking pays the service fee and the deposit online.
- [ ] Owner's to-do after deploying: check the two percentages and the deposit waiting time in Admin > Settings; review and publish the new agreement drafts.
