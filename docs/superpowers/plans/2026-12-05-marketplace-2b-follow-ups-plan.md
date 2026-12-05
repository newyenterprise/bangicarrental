# Marketplace Stage 2B Follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the two switch-gating lists of the stage 2B follow-ups: first what must hold before any car is set to request-first (Tasks 1–3, no migration), then what must hold before community bookings are switched on (Tasks 4–10).

**Architecture:** Each follow-up is fixed where it lives. Race-prone money writes move into SQL functions that lock the booking row (the lock `request_booking_refund` already takes), so a cap or a status is read and written under one lock. Anything that can be left half done by a crash gets a cron sweep that finds it by its ledger keys and finishes it, and the admin is emailed and shown it on Admin > Today when the sweep cannot. Two host actions whose steps can be split by a crash (refusing a handover, approving a date change) become one SQL transaction each.

**Tech Stack:** Next.js 16.4.6 App Router, React 19, Supabase Postgres (RLS, `security_barrier` views), Billplz and Stripe, Resend outbox, zod, vitest with PGlite, Playwright, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-03-community-marketplace-design.md` ("Finding and booking" request-first, "Cancelling", "Host earnings and payouts", "Handover"). The list being worked: `docs/superpowers/plans/2026-12-05-marketplace-stage-2b-follow-ups.md`. Conventions: `docs/superpowers/plans/2026-12-03-marketplace-stage-2b-booking-rules.md` and `docs/superpowers/plans/2026-12-05-marketplace-stage-3-places-and-foreign-renters.md`. Stage 3 is merged on `main`: delivery fees are refunded under the `rental` purpose (`rentalCap`), and `refundDeductionFor` splits a rental refund into rental (less commission) and delivery (in full).

## Owner decisions (proposed)

The plan needs these product calls. Each is made below where it is used and marked **Owner decision (proposed)**; the owner can change any of them before the task runs.

1. **Negative host balance** (Task 7): listed under "Owes the platform" on Admin > Payouts and carried forward against later earnings, as the spec says. A host who repays by transfer is recorded with the existing ledger-entry form as a positive adjustment. *Alternative:* refuse new bookings on the host's cars while the balance is negative.
2. **Goodwill refund on a cancelled booking** (Task 4): the "Deduct from the host's earning" box is offered and ticked by default, as for a returned booking; the deduction is the refund less commission, never counting delivery fees. *Alternative:* offered but unticked by default.
3. **A Stripe refund that errored but went through later** (Task 4): the deduction the admin asked for is written automatically when Stripe reports the refund. *Alternative:* email the admin to record the adjustment by hand.
4. **Retrying a refund the provider refused on a cancellation** (Task 6): retried automatically up to 3 attempts in all, at least 1 hour apart, under new keys; after that the admin pays it by hand, as today. *Alternative:* never retried (today's rule), only the batch fairness fix.
5. **Host money problems** (Task 5): an earning the catch-up cannot record, and a deduction that cannot be given back for an hour, are each emailed to the admin once and listed on Admin > Today until resolved. *Alternative:* Today only, no email.
6. **Community bookings cancelled by the cron** (Task 8): one admin email per booking (deadline or expired papers). *Alternative:* one daily digest.
7. **A checklist item that opens again while community bookings are on** (Task 10): the admin is emailed (once a day per set of open items) and Admin > Today shows a red "no longer done" list; bookings are **not** switched off automatically. *Alternative:* switch community bookings off automatically and email the admin.
8. **`request_unpaid` while a payment is still processing** (Task 2): the renter reads that the dates were released, a payment they started is still with their bank, and if it goes through the business contacts them and refunds it in full if the booking cannot go ahead. *Alternative:* keep the dates held until the bank answers (would need the hold logic changed, not only words).

## Global Constraints

- Read the relevant guide in `node_modules/next/dist/docs/` before writing any Next.js code (`AGENTS.md`): server actions and route handlers in particular. Heed deprecation notices.
- Work on a branch `marketplace-2b-follow-ups` from `main` after `stage-3-prelaunch-fixes` is merged.
- New migrations are new files numbered from `20261207000100`. Never edit an existing migration: every one up to `20261206000500` is applied to production.
- Production migrations go through the Supabase MCP connector, which declines any migration text containing `DROP FUNCTION`, `DROP CONSTRAINT`, `DROP INDEX`, the word DELETE in a statement, a comment, a function body or the word "deleted", or an `UPDATE` without `WHERE`. An `on delete cascade` or `on delete set null` clause of a foreign key is accepted: `20261206000500_foreign_drivers.sql` (`permit_waived_by ... on delete set null`) went through the connector on 2026-12-05. So:
  - never change an applied function's argument list: add a new function with a new name and leave the old one working;
  - never alter an existing check constraint: add a new column or table with its own;
  - a view gains columns only at the end, with `create or replace view`, keeping `security_barrier` and its grants;
  - a new foreign key may use `on delete cascade` or `on delete set null` where that is the right behaviour; if it has none, `scripts/cleanup-test-data.mjs` removes the child rows before their parents;
  - anything unavoidable goes in `supabase/manual/` as a hand-run script with a README note.
- New SQL functions are `security definer`, `set search_path = public`, revoked from `public, anon, authenticated` and granted to `service_role` only. New tables enable RLS and revoke all from `anon, authenticated`.
- Every renter-facing string exists in Malay and English in `src/lib/i18n/ms.ts` and `en.ts`. Admin and host pages use the inline `L('BM','EN')` pattern; operator emails are bilingual in one message, as the existing `admin_*` templates are.
- Money is integer sen (`src/lib/money.ts`); times are Asia/Kuala_Lumpur (`src/lib/time.ts`).
- Writes use `createServiceClient()` after an explicit permission check. Every admin or money action calls `audit()`. Never put bank account numbers, ID numbers or a renter's delivery address in audit metadata, emails to the admin, or `console.*` lines; log a booking id and an error code.
- Tests are written first (TDD). Unit and PGlite tests: `pnpm test` (single files with `pnpm vitest run <file>`). Browser and integration tests run only through `pnpm test:local`, never plain `pnpm test:e2e`, `pnpm test:integration` or `pnpm db:push`. Run `rm -rf .next` after a build before `pnpm test:local`, and never typecheck or build while it runs. Never read or print `.env.local` or `.env.rehearsal`.
- Before each commit: `pnpm test && pnpm typecheck && pnpm lint`; tasks that touch pages also `pnpm build`.
- Commit messages: one plain sentence in the repository's style, ending with the attribution line the session gives.
- Community bookings stay off, and no car is set to request-first, until the tasks of the respective gate are deployed. Tasks 1–3 close the request-first gate and need no migration (an image deploy is enough); Tasks 4–10 close the community gate.

## Review Focus

1. **A request with two checkouts after its window:** the Stripe session expires (webhook) while a Billplz bill of the same accepted request is still open past `pay_by`. The hold must stay until the cron has closed the bill; it is never released by the webhook. (Task 1)
2. **Two rental refunds deducted at once on one booking:** the sum of `refund-adjust:*` entries (net of reversals) never exceeds the earning, because the cap is computed in SQL under the booking lock. (Task 4)
3. **A goodwill rental refund on a late-cancelled booking that had KLIA fees:** the cancellation already refunded both fees under `rental`; the deduction is the goodwill refund less commission, capped by the earning, never "delivery in full". (Task 4)
4. **A cancellation whose Stripe rental refund keeps failing:** at most 3 attempts, an hour apart, and twenty such bookings never stop a fresh cancellation from settling in the next run. (Task 6)
5. **The host approves a date change while the car becomes busy:** the request stays pending, the booking is not moved, the host reads the conflict message; a crash after the approval never leaves an approved request on an unmoved booking. (Task 9)

## File Structure

| File | Responsibility |
|---|---|
| `src/lib/payments.ts` | Ending checkouts and releasing holds (Task 1); Stripe refund webhook (Task 4) |
| `src/lib/requests.ts` | Paying an accepted request; two-tabs cleanup (Task 1) |
| `src/lib/booking-state.ts`, `src/lib/pricing.ts` | Which request and deposit wording applies (Task 2) |
| `scripts/fake-billplz.mjs`, `tests/e2e/request-payment.spec.ts` | Local Billplz and the "Pay now" browser test (Task 3) |
| `src/lib/host/ledger.ts` | Refund deductions, give-backs and their sweep; host balances (Tasks 4, 5, 7) |
| `src/lib/refunds.ts` | Deduction intent; resuming a Stripe refund left pending (Tasks 4, 6) |
| `src/lib/cancellation.ts` | Settlement retries and batch fairness; admin email on a system cancellation (Tasks 6, 8) |
| `src/lib/deadlines.ts` | Deadline and expired-papers steps paged (Task 8) |
| `src/lib/refund-purpose.ts` (new) | `refundPurposeKey`, moved out of the email templates (Task 8) |
| `src/lib/handover.ts`, `src/lib/date-change.ts` | Atomic refusal and approval (Task 9) |
| `src/lib/community-watch.ts` (new) | Alert when a community item opens again (Task 10) |
| `supabase/migrations/20261207000100_refund_deductions.sql` | `refund_deduction_requests`, `record_refund_deduction`, `give_back_refund_deduction` (Task 4) |
| `supabase/migrations/20261207000200_host_money_checks.sql` | `refund_deductions_to_settle`, `host_money_to_check` (Task 5) |
| `supabase/migrations/20261207000300_settle_attempts.sql` | `bookings.settle_attempted_at` (Task 6) |
| `supabase/migrations/20261207000400_host_balances.sql` | `host_balances()` (Task 7) |
| `supabase/migrations/20261207000500_host_actions.sql` | `record_handover_refusal`, `approve_date_change` (Task 9) |

Items of the "Later" list fixed for free because a task is already in that code: a stale Stripe refund event overwriting a failed refund (Task 4), `payable_host_entries` truncated at 1000 rows (Task 7), a failed reminder email still counting as queued (Task 8), a throw in `ensureAgreementCurrent` resetting an approved date change (Task 9), and README cron item 3 not naming the last driver's approval (Task 10).

---

## Gate A: before any car is set to request-first

### Task 1: An ended checkout releases a hold only when every checkout has ended, and never quietly

**Files:**
- Modify: `src/lib/payments.ts` (`releaseAfterClosedCheckout`, lines 49–70), `src/lib/requests.ts` (two-tabs cleanup, lines 274–284)
- Test: `tests/unit/closed-checkout.test.ts` (new), `tests/unit/requests.test.ts`

**Interfaces:**
- Produces: `releaseAfterClosedCheckout(bookingId, checkoutSessionId, paymentStatus)` keeps its signature and return (`Promise<boolean>`, true when the hold was released) with these rules, in order:
  1. Reads the booking's `approval_status` (error throws, as today).
  2. Reads the booking's other checkouts: `payments` with `booking_id`, `status in ('open','processing')`, `checkout_session_id` not null and `neq` this session. A read error throws. If any exists, it marks this session's row `paymentStatus` (guarded `.in('status', ['open','processing'])`), and for `'failed'` on an accepted request sets the booking `payment_status 'unpaid'` as today; it releases nothing and returns false. The hold expiry (`reconcileExpiredHolds`) closes the others and releases.
  3. Otherwise as today (`release_booking_hold` for a booking that is not an accepted request, `release_hold_if_due` for one that is), but every `error` of every call — the two RPCs, the payments update and the bookings update — throws `new Error('<step> failed')`, so the Billplz callback and the Stripe webhook answer 500 and the provider retries. A read of data where `error` is set is never treated as "nothing to do".
- Produces, two-tabs cleanup in `payForAcceptedRequest`: for each extra open checkout, `closeCheckout(extra)`, then `syncPayment(extra, { release: false })` (a throw counts as `'open'`). Only an `'expired'` outcome marks its row `expired` (guarded `.eq('status','open')`). `'paid'`, `'processing'` or `'needs_attention'` throw `PayRefused('PAYMENT_STARTED')`. `'open'` leaves the row open (the hold expiry closes it later) and logs `[request] extra checkout not closed` with the booking id.

- [ ] **Step 1: Write the failing tests** in `tests/unit/closed-checkout.test.ts`, mocking `@/lib/supabase/server` with `fakeSupabase` and `@/lib/billplz` as `requests.test.ts` does, driving `applyBillplzBill({ id: 'bill_1', state: 'deleted', paid: false, ... })` and `handleStripeEvent` for `checkout.session.async_payment_failed`:
  - `it('keeps the hold when another checkout of the booking is still open, and marks only this one ended')`: other live payment row exists → no `release_booking_hold` / `release_hold_if_due` rpc call; an update of `payments` with `{ status: 'expired' }` filtered on `checkout_session_id = 'bill_1'`.
  - `it('releases the hold when this was the last checkout')`: no other live row → `release_booking_hold` called once with `p_payment_status: 'expired'`.
  - `it('throws when the release fails, so the provider sends it again')`: `release_booking_hold` answers `{ error: { code: 'XX000' } }` → `applyBillplzBill` rejects.
  - `it('throws when marking an accepted request\'s ended checkout fails')`: approval `accepted`, `release_hold_if_due` → `false`, payments update → error → rejects.
  - `it('throws when an accepted request\'s failed payment cannot be set back to unpaid')` via `async_payment_failed`.
  - In `tests/unit/requests.test.ts`, inside the existing "Pay now" describe: `it('leaves the second checkout open, not expired, when its provider will not close it')` (`deleteBill` resolves but `getBill` still says `due` → no `payments` update to `expired` for `bill_2`; the first bill's URL is returned) and `it('refuses with PAYMENT_STARTED when the second checkout was paid meanwhile')`.
- [ ] **Step 2: Run them and see them fail.** `pnpm vitest run tests/unit/closed-checkout.test.ts tests/unit/requests.test.ts`
- [ ] **Step 3: Implement** the two changes above.
- [ ] **Step 4: Run** the two files, then `pnpm test && pnpm typecheck && pnpm lint`. All pass, including `reconcile-holds.test.ts` and `release-hold.test.ts`.
- [ ] **Step 5: Commit.** "Release a checkout hold only once every checkout of the booking has ended, fail loudly when the release or its updates fail so the provider retries, and mark a second checkout expired only once its provider confirms it."

### Task 2: A request's page says what happened to the money

**Files:**
- Modify: `src/lib/booking-state.ts`, `src/lib/pricing.ts` (`depositStatusKey`), `src/app/(site)/bookings/[id]/page.tsx` (lines 50, 196), `src/lib/i18n/ms.ts`, `src/lib/i18n/en.ts`
- Test: `tests/unit/core.test.ts` (or the file that already tests `requestState`; find it with `rg "requestState" tests/unit`), `tests/unit/pricing.test.ts`

**Interfaces:**
- Produces, `booking-state.ts`: `requestEndedBody(booking: Pick<Booking, 'payment_status'>): 'unpaidBody' | 'unpaidProcessingBody'` — `'unpaidProcessingBody'` when `payment_status === 'processing'`, else `'unpaidBody'`. The page uses it for `request_unpaid`.
- Produces, `pricing.ts`: `depositStatusKey(status, depositOnline, charge: 'paid' | 'to_pay' | 'not_charged' = 'paid')`; with `status 'due'` and `depositOnline`, `'to_pay'` gives the new key `'depositInTotalToPay'` and `'not_charged'` gives `'depositNotCharged'`; everything else unchanged. The renter's page passes `'to_pay'` while the booking is `pending_payment` and never paid, `'not_charged'` when it ended without a payment (`status` not `confirmed` and `paid_at` null), else `'paid'`. Other callers keep the default.
- Copy (Owner decision 8, proposed):
  - `bookingRequest.unpaidProcessingBody` — en: "Payment was not completed by {time}, so the dates were released. A payment you started is still waiting for your bank: if it goes through, we will contact you and refund it in full if the booking cannot go ahead." ms: "Bayaran tidak selesai sebelum {time}, jadi tarikh telah dilepaskan. Bayaran yang anda mulakan masih menunggu pengesahan bank: jika ia berjaya, kami akan menghubungi anda dan memulangkannya sepenuhnya jika tempahan tidak dapat diteruskan."
  - `bookings.depositInTotalToPay` — en "Part of the total to pay", ms "Sebahagian daripada jumlah yang perlu dibayar"; `bookings.depositNotCharged` — en "Not charged", ms "Tidak dikenakan".
  - `unpaidBody` ("Nothing was charged") stays for every other payment status.

- [ ] **Step 1: Write the failing tests:** `requestEndedBody({ payment_status: 'processing' })` is `'unpaidProcessingBody'`; `'unpaid'`, `'failed'` and `'expired'` give `'unpaidBody'`. `depositStatusKey('due', true, 'to_pay')` is `'depositInTotalToPay'`, `('due', true, 'not_charged')` is `'depositNotCharged'`, `('due', true)` is still `'depositPaidWithBooking'`, `('due', false, 'to_pay')` is still `'depositDue'`. A test that both dictionaries have the three new keys (the existing ms/en key-parity test covers it if there is one).
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement** the two functions, the copy and the page's use of them.
- [ ] **Step 4: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build`.**
- [ ] **Step 5: Commit.** "Tell a renter whose request ended while a payment was still with the bank that it will be refunded if the booking cannot go ahead, and show an unpaid request's deposit as part of the total to pay rather than paid."

### Task 3: A local Billplz, and a browser test that pays an accepted request

**Files:**
- Create: `scripts/fake-billplz.mjs`, `tests/e2e/request-payment.spec.ts`, `tests/unit/fake-billplz.test.ts`
- Modify: `src/lib/env.ts` (`billplzBaseUrl`), `src/lib/billplz.ts` (`billplzBaseUrl()`), `scripts/local-stack.mjs` (write `BILLPLZ_BASE_URL=http://127.0.0.1:3199` into `.env.rehearsal`), `.env.example` (`BILLPLZ_BASE_URL=` with a comment: local tests only), `tests/unit/local-stack.test.ts`, `docs/superpowers/plans/2026-12-05-marketplace-stage-2b-follow-ups.md`
- Read first: `src/lib/billplz.ts` (`signatureSource`, `computeSignature`, `verifySignature`, `redirectPairs`), `src/app/api/billplz/callback/route.ts`, `src/app/(site)/book/status/page.tsx`, the request test in `tests/e2e/booking-rules.spec.ts` (around line 825) for its helpers.

**Interfaces:**
- Produces, `env.billplzBaseUrl: string` — `process.env.BILLPLZ_BASE_URL` only when it parses as an `http:` URL whose host is `127.0.0.1` or `localhost`, else `''`. `billplzBaseUrl()` returns it when set, else the sandbox or live address as today. A non-loopback value is ignored, so production can never be pointed elsewhere.
- Produces, `scripts/fake-billplz.mjs`: `export function startFakeBillplz({ port, signatureKey, appUrl }): Promise<{ close(): Promise<void>; bills: Map<string, object> }>` — a `node:http` server implementing `POST /api/v3/bills` (returns `{ id, url: 'http://127.0.0.1:<port>/pay/<id>', state: 'due', paid: false, amount, ... }`), `GET /api/v3/bills/:id`, the bill removal verb Billplz uses on `/api/v3/bills/:id` (as `src/lib/billplz.ts` calls it; sets `state` to the removed state), `GET /pay/:id` (an HTML page with a button `Pay`), and `POST /pay/:id` (marks the bill paid, POSTs the form-encoded callback to the bill's `callback_url` signed with `computeSignature`'s algorithm reimplemented in the script, then answers 302 to the bill's `redirect_url` with signed `billplz[id]`, `billplz[paid]`, `billplz[paid_at]`, `billplz[x_signature]`). It never runs in the app; only the spec starts it.
- The spec starts it in `test.beforeAll` on port 3199 with the signature key from `process.env.BILLPLZ_X_SIGNATURE_KEY` and closes it in `afterAll`. While it is not running (every other spec), Billplz calls fail as they do today.

- [ ] **Step 1: Write the failing unit tests.** `tests/unit/fake-billplz.test.ts`: the callback fields and the redirect pairs the fake signs pass `verifySignature` and `redirectPairs` + `verifySignature` from `src/lib/billplz.ts` with the same key. An env test: `BILLPLZ_BASE_URL=http://127.0.0.1:3199` is used, `https://evil.example` and `http://10.0.0.1:3199` are ignored. `local-stack.test.ts`: the rehearsal file has `BILLPLZ_BASE_URL=http://127.0.0.1:3199`.
- [ ] **Step 2: Run and see them fail.** Implement env, `billplzBaseUrl`, the fake and the local-stack line. Run again: pass.
- [ ] **Step 3: Write the browser test** `tests/e2e/request-payment.spec.ts`, `test('a renter pays an accepted request through Billplz and the booking is confirmed')`: set a test car to request-first (as the existing request test does), the renter sends a request in the browser, the host accepts in the browser, the renter opens the booking page and presses "Bayar sekarang / Pay now" (`getByTestId('pay-request').getByRole('button')`), lands on `127.0.0.1:3199/pay/…`, presses Pay, is sent back to `/book/status`, and the booking page then shows no `pay-request` and `next-*` is not a `request_*` state. Assert in the database: one `payments` row for the booking with `status 'succeeded'`, booking `status 'confirmed'`, `payment_status 'paid'`. Second test in the same describe: `test('pressing Pay now twice reopens the same bill')` — the fake has exactly one bill for the booking. Clean up as `booking-rules.spec.ts` does (all records `*@example.test`).
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck && pnpm lint && pnpm build`, `rm -rf .next`, then `pnpm test:local`. All pass.
- [ ] **Step 5: Strike the five items of "Before any car is set to request-first"** in the follow-ups document (`~~…~~ Done in the 2B follow-ups (Task n).`, as `2026-12-04-marketplace-stage-2a-follow-ups.md` does) and add one line under the list: "Request-first may be set once Tasks 1–3 are deployed (image only, no migration)."
- [ ] **Step 6: Commit.** "Add a local Billplz for the browser tests and test paying an accepted request from Pay now to Billplz's callback."

**Checkpoint A:** Tasks 1–3 add no migration. The branch can be merged and the image deployed here; a car may be set to request-first after that deploy.

---

## Gate B: before community bookings are switched on

### Task 4: Refund deductions under the booking's lock, for cancelled bookings, and for Stripe refunds that go through late

**Files:**
- Create: `supabase/migrations/20261207000100_refund_deductions.sql`
- Modify: `src/lib/host/ledger.ts` (`deductRefundFromEarning`, `reverseRefundDeduction`), `src/lib/refunds.ts` (`issueRefund`), `src/lib/payments.ts` (`applyStripeRefund`), `src/app/admin/bookings/[id]/actions.ts` (`refundAction`), `src/app/admin/bookings/[id]/page.tsx` (checkbox condition, line ~498), `scripts/cleanup-test-data.mjs`
- Test: `tests/db/money.test.ts` (new describe), `tests/unit/refund-deduction.test.ts`, `tests/unit/refund-reversal.test.ts`, `tests/unit/refunds.test.ts`

**Interfaces:**
- Migration:
  - Table `refund_deduction_requests (refund_id uuid primary key references public.refunds (id), booking_id uuid not null references public.bookings (id), requested_by uuid, created_at timestamptz not null default now())`. No `on delete` clause; no foreign key to `auth.users`. RLS on, revoke all from `anon, authenticated`, grant all to `service_role`.
  - `record_refund_deduction(p_refund_id uuid, p_amount_sen int, p_actor uuid) returns jsonb`: locks the refund's booking row (`for update`), then reads the refund; `{status:'refund_failed'}` if the refund is `failed`; reads the `earning:<booking>` entry (`{status:'no_earning'}` if none); if `refund-adjust:<refund>` exists returns `{status:'duplicate', amount_sen, paid_out}`; `already = -(sum of amount_sen of the booking's entries whose key is like 'refund-adjust:%' or 'refund-adjust-reversal:%')`; `amount = least(p_amount_sen, earning - already)`; `{status:'nothing_left'}` when `amount <= 0`; else calls `record_host_ledger_entry(host, booking, 'adjustment', -amount, <the existing bilingual note>, 'refund-adjust:'||refund, p_actor)` and returns `{status:'recorded', amount_sen: amount, paid_out: earning.payout_id is not null}`.
  - `give_back_refund_deduction(p_refund_id uuid, p_actor uuid) returns jsonb`: locks the same booking row, reads `refund-adjust:<refund>` (`{status:'none'}` if absent) and the refund (`{status:'none'}` unless `failed`), writes `+amount` under `refund-adjust-reversal:<refund>` with the existing note, returns `{status:'recorded'|'duplicate', amount_sen}`.
- Produces, `ledger.ts`:
  - `deductRefundFromEarning(input: { refundId: string; actor: SessionUser | null })` (actor may now be null: the system). Same `RefundDeduction` type, plus reason `'cancellation_refund'`. Applies to a community booking that is `returned`, **or** `cancelled` with an earning entry (Owner decision 2, proposed). A refund whose `idempotency_key` starts with `cancel:` (the cancellation's own refunds) is `not_applicable: 'cancellation_refund'`. The amount offered: `refundDeductionFor(...)` for a returned booking (unchanged), `refundDeductionSen(refundSen, commissionPct)` for a cancelled one (the host never earned the delivery fees of a cancelled booking). The write and the cap go through `record_refund_deduction`; the audit entry `host_ledger.refund_adjustment` is written on `recorded`, `actor` null meaning the system.
  - `reverseRefundDeduction` keeps its signature and result and calls `give_back_refund_deduction`; on an RPC error it audits `host_ledger.refund_reversal_failed` as today.
  - `honourDeductionRequest(refundId: string): Promise<RefundDeduction | null>`: null when no `refund_deduction_requests` row exists; else `deductRefundFromEarning({ refundId, actor: null })`.
- Produces, `refunds.ts`: `issueRefund` input gains `deductFromHost?: boolean`. When true, the purpose is `rental` and the refund is new (not duplicate), it inserts the `refund_deduction_requests` row (refund id, booking id, actor id) **before** calling Stripe; an insert error is logged with the refund id and does not stop the refund.
- Produces, `payments.ts` `applyStripeRefund`: reads the refund live (`getStripe().refunds.retrieve(refund.id)`) and uses that, not the event's copy (fixes the "Later" stale-event item). A row already `failed` with a `provider_refund_id` (failed at Stripe) is never moved to another status; a row `failed` with no `provider_refund_id` (failed by our own error handling) may move to `pending` or `succeeded`. Whenever the resulting status is not `failed`, it calls `honourDeductionRequest(row.id)` (Owner decision 3, proposed); a `failed` result of that is logged, not thrown (Task 5's sweep retries it).
- Produces, admin: `refundAction` passes `deductFromHost: purpose === 'rental' && form.get('deduct_from_host') === 'on'`; the immediate deduction call stays. The page shows the checkbox when `community && earning && (booking.rental_status === 'returned' || booking.status === 'cancelled')`, ticked by default, with the hint naming "the refund less commission".
- Cleanup: `scripts/cleanup-test-data.mjs` removes `refund_deduction_requests` rows of the test bookings before the bookings (next to the handover notes step, line ~237).

- [ ] **Step 1: Write the failing PGlite tests** (new describe `refund deductions` in `tests/db/money.test.ts`, using its existing helpers for a returned community booking with an earning of RM90.00 and two rental refunds of RM100.00): `record_refund_deduction(r1, 9000)` → `recorded` 9000; `record_refund_deduction(r2, 9000)` → `nothing_left`; a third call for `r1` → `duplicate`; a refund marked `failed` → `refund_failed` and no entry; `give_back_refund_deduction(r1)` → `none` while `r1` is pending, `recorded` 9000 once it is failed, `duplicate` after; then `record_refund_deduction(r2, 9000)` → `recorded` 9000 (the give-back freed the cap). Both functions are executable by `service_role` only (the existing grants check list). The migration text contains none of the refused words (add the file to the existing connector-rule check in `money.test.ts` or `agreement-drafts.test.ts` if one lists files; else add `it('keeps the new migrations acceptable to the connector')` reading every `20261207*` file and asserting `/drop function|drop constraint|drop index/i` does not match, `delete` appears only as `on delete cascade` or `on delete set null`, and every `update` has a `where`).
- [ ] **Step 2: Write the failing unit tests:** `refund-deduction.test.ts` — a cancelled community booking with earning 10800, commission 10%, KLIA fees refunded by the cancellation: a goodwill rental refund of 12000 passes `p_amount_sen: 10800` to `record_refund_deduction` (not "delivery in full"); a refund keyed `cancel:<id>:rental` → `not_applicable: 'cancellation_refund'` and no rpc; a booking neither returned nor cancelled → `not_returned`. `refunds.test.ts` — `issueRefund({ ..., deductFromHost: true })` inserts the request row before `refunds.create` is called (order of calls), and not for a duplicate or a `deposit` refund. A `payments` webhook test (in `refund-reversal.test.ts` or a new `stripe-refund-webhook.test.ts`): a row failed with `failure_reason 'api_connection_error'` and no provider id becomes `succeeded` from the live refund and `record_refund_deduction` is called; a row failed at Stripe (provider id set) stays `failed` when the live refund says `succeeded`.
- [ ] **Step 3: Run and see them fail.** Implement the migration and the code above.
- [ ] **Step 4: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build`.**
- [ ] **Step 5: Commit.** "Cap a refund's deduction from the host's earning in the database under the booking's lock, offer it on cancelled bookings with an earning, remember the admin's choice so a Stripe refund that went through after an error is still deducted, and read Stripe refunds live so a stale event cannot undo a failure."

### Task 5: Half-done deductions are finished by the cron, and the admin hears of what is stuck

**Files:**
- Create: `supabase/migrations/20261207000200_host_money_checks.sql`
- Modify: `src/lib/host/ledger.ts`, `src/app/api/cron/tick/route.ts`, `src/lib/email/templates.ts`, `src/app/admin/page.tsx`
- Test: `tests/db/money.test.ts`, `tests/unit/refund-reversal.test.ts`, `tests/unit/cron-tick.test.ts`, `tests/unit/email-templates.test.ts`

**Interfaces:**
- Migration:
  - `refund_deductions_to_settle(p_limit int) returns table (refund_id uuid, action text, since timestamptz)`: `'give_back'` for each `refund-adjust:<id>` entry whose refund is `failed` and has no `refund-adjust-reversal:<id>` (`since` = the refund's `updated_at`); `'deduct'` for each `refund_deduction_requests` row whose refund is not `failed`, has no `refund-adjust:<id>`, and whose booking has an `earning:` entry (`since` = the request's `created_at`). Oldest first, `p_limit` rows.
  - `host_money_to_check() returns table (kind text, booking_id uuid, refund_id uuid, since timestamptz)`: `'earning_missing'` — a returned community booking with no `earning:` entry and a `host_earning.catch_up_failed` audit row (`since` = its first such row); `'deduction_not_given_back'` — the `give_back` rows above whose `since` is more than 1 hour ago.
- Produces, `ledger.ts`:
  - `settleRefundDeductions(limit = 20): Promise<{ deducted: number; givenBack: number; failed: number }>` — runs `refund_deductions_to_settle` and calls `deductRefundFromEarning({ refundId, actor: null })` or `reverseRefundDeduction({ refundId, actor: null })` for each, one failure not stopping the rest.
  - `alertHostMoneyProblems(): Promise<number>` — for each `host_money_to_check()` row, `enqueueEmail({ dedupeKey: 'admin_host_money_check:' + kind + ':' + (refund_id ?? booking_id), to: 'admin', locale: 'ms', template: 'admin_host_money_check', bookingId: booking_id, data: { kind } })` (Owner decision 5, proposed). Returns how many rows.
  - `listHostMoneyToCheck(): Promise<{ kind: 'earning_missing' | 'deduction_not_given_back'; bookingId: string; refundId: string | null; since: string }[]>` for the admin page (`assertAdmin` first).
- Produces, cron: after `earnings`, `refund_deductions: run('refund_deductions', settleRefundDeductions)` then `host_money: run('host_money', alertHostMoneyProblems)`, both before `emails`, both in the JSON response.
- Produces, template `admin_host_money_check` (add to `EmailTemplate`): bilingual; `earning_missing`: "Pendapatan hos untuk tempahan ini tidak dapat direkodkan oleh tugas berjadual. Rekodkan secara manual di Bayaran kepada hos. / The scheduled task could not record the host's earning for this booking. Record it by hand on Host payouts."; `deduction_not_given_back`: "Bayaran balik sewa gagal tetapi potongannya daripada pendapatan hos belum dipulangkan. Ia dicuba semula setiap minit; jika ia kekal, rekodkan pelarasan di Bayaran kepada hos. / A rental refund failed but its deduction from the host's earning has not been given back. It is tried every minute; if it stays, record an adjustment on Host payouts."; button to the admin booking page. No bank details; the booking is named by its reference.
- Produces, Admin > Today: a section `id="host-money"` titled `L('Wang hos untuk disemak', 'Host money to check')`, shown only when the list is not empty, one `BookingLink` per row with the kind in words and the time since.

- [ ] **Step 1: Write the failing tests.** PGlite: a deduction whose refund is then set `failed` appears as `give_back`; after `give_back_refund_deduction` it is gone; a request row for a pending refund without an adjustment appears as `deduct`; `host_money_to_check` lists the failed-for-two-hours give-back and not the failed-ten-minutes-ago one, and lists a returned community booking with a `catch_up_failed` row and no earning. Unit: `settleRefundDeductions` calls the right function per action and counts one failure without stopping; `alertHostMoneyProblems` queues one email per row with the dedupe keys above; cron response includes `refund_deductions` and `host_money` and a throw in one yields `{ error: true }` for it only; the template renders both kinds in both languages and contains no account number field.
- [ ] **Step 2: Run and see them fail.** Implement.
- [ ] **Step 3: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build`.**
- [ ] **Step 4: Commit.** "Finish a refund deduction or its give-back that a crash or a failed webhook left half done from the scheduled task, and email the admin and list on Today an earning or a give-back that stays stuck."

### Task 6: Cancellation refunds left pending are resumed, refused ones retried, and the settle batch is fair

**Files:**
- Create: `supabase/migrations/20261207000300_settle_attempts.sql`
- Modify: `src/lib/refunds.ts`, `src/lib/cancellation.ts`, `src/lib/email/templates.ts` (`admin_cancellation_unsettled` wording), `src/lib/types.ts`, `tests/unit/fake-supabase.ts` (record `order`'s `nullsFirst`)
- Test: `tests/unit/cancellation.test.ts`, `tests/unit/refunds.test.ts`, `tests/db/booking-rules.test.ts`

**Interfaces:**
- Migration: `alter table public.bookings add column settle_attempted_at timestamptz;` and an index on `(settle_attempted_at)` where `status = 'cancelled' and cancellation_settled_at is null`.
- Produces, `refunds.ts`:
  - `resumeStripeRefund(refund: Pick<Refund, 'id' | 'booking_id' | 'amount_sen' | 'purpose' | 'idempotency_key'>, paymentIntentId: string): Promise<'pending' | 'succeeded' | 'failed'>` — lists `getStripe().refunds.list({ payment_intent, limit: 100 })`; a refund whose `metadata.refund_row_id === refund.id` is applied to the row (status, provider id, failure reason) and `sync_refund_totals` is run; with none, creates it with the same Stripe idempotency key `refund-${idempotency_key}` and metadata as `issueRefund` does, then applies it.
  - `issueRefund`, on a duplicate whose status is `pending`: reads the row (`provider_refund_id`, `payment_id`, `created_at`) and its payment (`provider`, `payment_intent_id`); when the payment is Stripe, the row has no provider id and was created more than 2 minutes ago, calls `resumeStripeRefund` and returns `{ ok: true, duplicate: true, status: <resumed> }`; a Stripe error returns `{ ok: false, code: 'PROVIDER_UNAVAILABLE' }` (retried by the next run, not counted as refused).
- Produces, `cancellation.ts` (Owner decision 4, proposed): constants `REFUND_ATTEMPTS = 3`, `RETRY_AFTER_MS = 3_600_000`, and a pure exported `refundAttemptKey(bookingId: string, purpose: 'rental' | 'service_fee', attempts: Pick<Refund, 'idempotency_key' | 'status' | 'failure_reason' | 'updated_at' | 'created_at'>[], now: Date): { key: string } | { refused: 'exhausted' | 'waiting' | 'cancelled' }`. `attempts` are the booking's refunds of that purpose whose key is `cancel:{id}:{purpose}` or starts with `cancel:{id}:{purpose}:retry`. No attempt → `cancel:{id}:{purpose}`. Latest attempt not failed → its own key (the duplicate path above resumes it). Latest attempt cancelled by the admin (`isCancelledRefund`) → `refused: 'cancelled'`. Latest failed and fewer than 3 attempts and failed at least an hour ago → `cancel:{id}:{purpose}:retry{n+1}`; less than an hour → `refused: 'waiting'`; 3 attempts → `refused: 'exhausted'`. `settleCancellation` reads `idempotency_key, failure_reason, created_at, updated_at` with the refunds, uses the key, and counts a `refused` purpose as a failed step and in `refunds_failed` (so the admin's email says "pay it by hand" only when `exhausted` or `cancelled`; `waiting` reads "tried again within the hour").
  - `settleCancellation` stamps `settle_attempted_at = now()` (guarded `.eq('id', id).is('cancellation_settled_at', null)`) before its steps; `settlePendingCancellations` orders by `settle_attempted_at` ascending with nulls first, then `cancelled_at`, still 20 per run.

- [ ] **Step 1: Write the failing tests.** Pure: `refundAttemptKey` for each branch above (no attempts; latest pending; one failed 30 minutes ago → waiting; one failed 2 hours ago → `:retry2`; three failed → exhausted; latest cancelled → cancelled). `refunds.test.ts`: a duplicate pending Stripe refund 10 minutes old with no provider id and no matching Stripe refund creates one with key `refund-<key>`; with a matching one (metadata), creates nothing and stores its id; one 30 seconds old is left alone. `cancellation.test.ts`: a booking whose rental refund failed 2 hours ago issues `cancel:<id>:rental:retry2`; `settlePendingCancellations` orders by `settle_attempted_at` nulls first; `settleCancellation` stamps it. PGlite: the column exists and is null by default.
- [ ] **Step 2: Run and see them fail.** Implement.
- [ ] **Step 3: Run `pnpm test && pnpm typecheck && pnpm lint`.**
- [ ] **Step 4: Commit.** "Resume a card refund a crash left pending before Stripe was asked, retry a refused cancellation refund up to three times an hour apart, and settle unsettled cancellations in turn so stuck ones cannot fill the batch."

### Task 7: Admin > Payouts lists hosts who owe the platform, from balances worked out in SQL

**Files:**
- Create: `supabase/migrations/20261207000400_host_balances.sql`
- Modify: `src/lib/host/ledger.ts` (`listPayable`, new `listOwing`), `src/app/admin/payouts/page.tsx`
- Test: `tests/db/money.test.ts`, `tests/unit/payouts.test.ts`

**Interfaces:**
- Migration: `host_balances() returns table (host_id uuid, balance_sen bigint, entries int)` — per host, sum and count of entries with `payout_id is null and payable_at <= now()`, community hosts only (`hosts.is_business = false`). Service role only. (Fixes the "Later" 1000-row truncation for the amounts.)
- Produces, `ledger.ts`: `listPayable()` takes the balances from `host_balances()` (hosts with `balance_sen > 0`) and the entry items from `payable_host_entries()` filtered `.in('host_id', ids)`; the amount shown is the SQL balance even if the items list is cut short. `listOwing(): Promise<{ host: Host; balanceSen: number }[]>` — hosts with `balance_sen < 0`, the most owed first; `balanceSen` is negative.
- Produces, page: a section `id="owing"` titled `L('Hos berhutang dengan platform', 'Hosts who owe the platform')`, shown when the list is not empty: host name, amount owed as a positive RM figure, a link to `/admin/hosts/<id>`, and the hint (Owner decision 1, proposed): `L('Jumlah ini ditolak daripada pendapatan hos yang seterusnya. Jika hos membayar balik melalui pindahan, rekodkan pelarasan positif dengan rujukannya di bawah.', 'This is taken off the host’s next earnings. If the host pays it back by transfer, record a positive adjustment with its reference below.')`. No bank details in this section.

- [ ] **Step 1: Write the failing tests.** PGlite: a host with an earning of RM50 and a penalty of −RM80 has `balance_sen = -3000`; a paid-out entry and a future `payable_at` are not counted; the business host is absent. Unit: `listOwing` returns that host with −3000; `listPayable` leaves it out; a host with 1200 payable entries gets the SQL balance even when the items read returns 1000.
- [ ] **Step 2: Run and see them fail.** Implement.
- [ ] **Step 3: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build`.**
- [ ] **Step 4: Commit.** "List hosts whose balance is negative on Admin > Payouts, and work out every host's balance in the database so a long ledger can never cut it short."

### Task 8: Cancellations by the system tell the admin, the deadline steps cannot starve, and refund lines say which part

**Files:**
- Create: `src/lib/refund-purpose.ts`
- Modify: `src/lib/cancellation.ts` (`cancelBooking`), `src/lib/deadlines.ts`, `src/lib/email/templates.ts`, `src/app/(site)/bookings/[id]/page.tsx` (refund rows ~395–410, waiting notices ~262), `src/lib/i18n/ms.ts`, `src/lib/i18n/en.ts`, `tests/unit/fake-supabase.ts` (record `range(from, to)` as `['range', from, to]`)
- Test: `tests/unit/deadlines.test.ts`, `tests/unit/cancellation.test.ts`, `tests/unit/email-templates.test.ts`

**Interfaces:**
- Produces, `refund-purpose.ts`: `refundPurposeKey(purpose: string, booking: Pick<Booking, 'pickup_fee_sen' | 'return_fee_sen'>): 'rental' | 'rental_delivery' | 'service_fee' | 'deposit'` — moved unchanged from `templates.ts`, which imports it.
- Produces, `cancelBooking` (Owner decision 6, proposed): after the existing emails, when `actor === null`, `by` is `'deadline'` or `'expired_papers'` and the host is not the business, `enqueueEmail({ dedupeKey: 'admin_booking_cancelled_by_system:' + bookingId, to: 'admin', locale: 'ms', template: 'admin_booking_cancelled_by_system', bookingId, data: { by, refund_total_sen, host_earning_sen, host_penalty_sen } })`. Template: bilingual, says why (the paperwork deadline / the car's papers expired), the three amounts, the admin booking link.
- Produces, `deadlines.ts`: `BATCH = 50`, `MAX_PAGES = 10`. `enforceVerificationDeadlines` and `cancelForExpiredPapers` read their candidates page by page (`.order('starts_at').order('id').range(page * BATCH, page * BATCH + BATCH - 1)`), process each page as today, and stop at a short page or after `MAX_PAGES`. The queued-reminder read leaves out rows with `status = 'failed'` (the "Later" item: a reminder that failed to send no longer counts for the 3-hour rule).
- Produces, renter copy: `request.refundPending|refundDone|refundFailed|refundCancelled` and `bank.refundWaiting` gain `{purpose}`, filled from `d.email.refundPurpose[refundPurposeKey(r.purpose, booking)]`. en: "Refund of {amount} for the {purpose} is being processed" / "has been issued" / "failed. We'll contact you." / "was cancelled"; "A refund of {amount} for the {purpose} is waiting for a bank transfer". ms: "Bayaran balik {amount} untuk {purpose} sedang diproses" / "telah dibuat" / "gagal. Kami akan menghubungi anda." / "telah dibatalkan"; "Bayaran balik {amount} untuk {purpose} menunggu pindahan bank".

- [ ] **Step 1: Write the failing tests.** `deadlines.test.ts`: 50 ready-for-pickup bookings on page one and one owing booking past its deadline (reminded 4 hours before) on page two → the second page is read (`['range', 50, 99]`) and that booking is cancelled; a short first page reads no second; a reminder row with `status 'failed'` does not count, so the renter is reminded again with 3 hours and not cancelled. `cancelForExpiredPapers` pages the same way. `cancellation.test.ts`: a deadline cancellation of a community booking queues `admin_booking_cancelled_by_system` once; of a business booking, does not; a renter's own cancellation, does not. `email-templates.test.ts`: the new template in both languages; and a page-copy test that `refundDone` filled for a `service_fee` refund reads "for the service fee".
- [ ] **Step 2: Run and see them fail.** Implement.
- [ ] **Step 3: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build`.**
- [ ] **Step 4: Commit.** "Email the admin when the scheduled task cancels a community booking, page the deadline and expired-papers steps so ready bookings cannot starve the rest, stop counting a reminder that failed to send, and name the part of the payment each refund line returns."

### Task 9: A host's refusal and a date-change approval are each one transaction; the host's cancel is tested

**Files:**
- Create: `supabase/migrations/20261207000500_host_actions.sql`, `tests/unit/host-cancel-action.test.ts`
- Modify: `src/lib/handover.ts` (`refuseHandover`, lines 326–372), `src/lib/date-change.ts` (`decideDateChange`, lines 104–136)
- Test: `tests/db/handover-notes.test.ts`, `tests/db/booking-rules.test.ts`, `tests/unit/date-change.test.ts`, `tests/unit/handover-guards.test.ts`

**Interfaces:**
- Migration:
  - `record_handover_refusal(p_booking_id uuid, p_note text, p_actor uuid) returns text`: locks the booking; `'already'` if `handover_refused_at` is set; `'not_open'` unless `status = 'confirmed' and rental_status = 'not_started'`; else sets `handover_refused_at = now(), updated_at = now()` and inserts `handover_notes (booking_id, kind 'refused', note, created_by)` in the same transaction; `'recorded'`. Raises `NOTE_REQUIRED` for a trimmed note shorter than 3 characters.
  - `approve_date_change(p_request_id uuid, p_actor uuid) returns text`: locks the request (`for update`); `'already_decided'` unless it is `kind 'date_change'` and `pending`; calls `move_booking(booking_id, booking's vehicle_id, requested_starts_at, requested_ends_at, p_actor)` (its `UNAVAILABLE` or `NOT_MOVABLE` aborts everything, so the request stays pending); sets `status 'approved', admin_response null, decided_by p_actor, decided_at now()`; `'approved'`.
- Produces: `refuseHandover` calls `record_handover_refusal` instead of the update plus `writeHandoverNote`; the audit, email and messages stay as they are. `decideDateChange`'s approval keeps its checks (`dateChangeRefusal`, `findConflicts` for the message) and then calls `approve_date_change`; the `release()` restore is removed; an RPC error `UNAVAILABLE` returns `DATE_CHANGE_MESSAGE.conflict`, `'already_decided'` returns `ALREADY_DECIDED`, any other error `GENERIC_ERROR`; then `ensureAgreementCurrent(bookingId, actor)` — a throw there is logged and the approval stands (fixes the "Later" reset item). The decline path (one guarded update) is unchanged.
- Host cancel tests (`cancelAsHostAction`, `src/app/host/bookings/[id]/actions.ts`): mock the host session and the `host_bookings` read the action uses, and `@/lib/cancellation`.

- [ ] **Step 1: Write the failing tests.** PGlite: `record_handover_refusal` stores the refusal and the note together; a second call → `'already'` with still one note; on a picked-up booking → `'not_open'` and no note; `approve_date_change` on a free slot moves the booking and approves; with the slot taken by another booking it raises `UNAVAILABLE`, the request stays `pending` and the booking keeps its dates; a second call → `'already_decided'`. Unit `date-change.test.ts`: the rpc's `UNAVAILABLE` gives the conflict message and no restore update is made; `ensureAgreementCurrent` throwing still returns the approval. Unit `host-cancel-action.test.ts`: `it('refuses another host\'s booking without cancelling')`, `it('refuses when the penalty shown is stale')`, `it('refuses when the refund shown is stale')`, `it('refuses a reason shorter than 10 characters')`, `it('cancels as the host with the amounts shown and redirects')` (asserts `cancelBooking` called once with `by: 'host'`).
- [ ] **Step 2: Run and see them fail.** Implement.
- [ ] **Step 3: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build`, `rm -rf .next`, `pnpm test:local`** (the host date-change and refusal browser tests must still pass).
- [ ] **Step 4: Commit.** "Record a refused handover and its note in one transaction, approve a date change and move the booking in one transaction so a failure or crash never leaves them apart, and test the host's cancel action."

### Task 10: The opening checklist is tested at the gate and watched after the switch; README and follow-ups updated

**Files:**
- Create: `src/lib/community-watch.ts`, `tests/unit/community-gate.test.ts`
- Modify: `src/app/admin/page.tsx` (lines 197–211), `src/app/admin/settings/page.tsx` (line ~62), `src/app/api/cron/tick/route.ts`, `src/lib/email/templates.ts` (new bookingless template), `README.md`, `docs/superpowers/plans/2026-12-05-marketplace-stage-2b-follow-ups.md`
- Test: `tests/unit/community-gate.test.ts`, `tests/unit/cron-tick.test.ts`, `tests/unit/email-templates.test.ts`

**Interfaces:**
- Produces, `community-watch.ts` (Owner decision 7, proposed): `alertCommunityNotReady(now: Date = new Date()): Promise<string[]>` — when `settings.community_bookings_enabled` and `!launch.communityReady`, queues `admin_community_not_ready` (bookingless, add to `BOOKINGLESS_TEMPLATES`) with `dedupeKey: 'admin_community_not_ready:' + klDateKey(now) + ':' + keys.sort().join(',')` and `data: { items: [{ ms, en }] }`; returns the open keys (empty otherwise). Never switches bookings off. The cron runs it once an hour (`new Date().getMinutes() === 17`), as `community_watch` in the response.
- Produces, Admin > Today: with community bookings on and an item open, the section title becomes `L('Tempahan komuniti dibuka, tetapi perkara ini tidak lagi lengkap', 'Community bookings are open, but these are no longer done')` with a `tag-danger` marker; with them off it stays "Before opening community bookings"; with them on and all done it is hidden. The settings page line follows the same rule.
- Template `admin_community_not_ready`: bilingual, lists the open items, says bookings were not switched off, button to `/admin`.

- [ ] **Step 1: Write the failing tests.** `community-gate.test.ts` drives `saveHostSettingsAction` (mock `@/lib/settings` `getLaunchStatus` and `getSettings`, the service client, `assertAdmin`, `audit`): with community bookings off before, the form switching them on, and only `limits` open → error lists "Price limits for every car type" / "Had harga untuk setiap jenis kereta" and no `app_settings` update; the same with only `agreement_host` open; with only `fees` open → saved (the save confirms them). `alertCommunityNotReady`: on and `agreement_host` open → one email with the key above; off → none; on and ready → none. Cron: `community_watch` runs only at minute 17. Template in both languages.
- [ ] **Step 2: Run and see them fail.** Implement.
- [ ] **Step 3: README.**
  - In "Membuka tempahan komuniti / Opening community bookings", item 4: a rental refund on a returned **or cancelled** community booking with an earning can be deducted (less commission; never delivery on a cancelled booking); the choice is kept if a card refund goes through after an error; a failed refund's deduction is given back by the cron; Admin > Payouts lists hosts who owe the platform and how they repay; "Host money to check" on Today and its email replace "check Admin > Audit for `host_earning.catch_up_failed`". Item 5: add the new cron steps (`refund_deductions`, `host_money`, hourly `community_watch`), the refund retries (3 attempts an hour apart) and the admin email for community bookings the cron cancels; in cron item 3 name "the last driver's approval" among the moments a step becomes the renter's. Item 1: the admin is alerted if an item opens again after the switch.
  - New deploy section "Deploying the stage 2B follow-ups, in this order": (1) apply `20261207000100_refund_deductions` … `20261207000500_host_actions` in order through the connector and mark them applied as for stage 2A; spot check `select proname from pg_proc where proname in ('record_refund_deduction','give_back_refund_deduction','refund_deductions_to_settle','host_money_to_check','host_balances','record_handover_refusal','approve_date_change');` returns seven rows; (2) deploy the image straight after and check `/api/health?deep=1`; (3) the scheduled task's response has `refund_deductions` and `host_money`, none `{"error":true}`; (4) only then: request-first may be set on any car (if Checkpoint A was not deployed separately), and community bookings may be switched on once the checklist is complete. Note that `scripts/cleanup-test-data.mjs` now clears `refund_deduction_requests` first.
- [ ] **Step 4: Follow-ups document.** Strike every item of "Before community bookings are switched on" with "Done in the 2B follow-ups (Task n)", and the five "Later" items fixed for free (stale Stripe refund event, `payable_host_entries` truncation, failed reminder counted as queued, `ensureAgreementCurrent` reset, README cron item 3). Leave the rest of "Later" as it is.
- [ ] **Step 5: Run `pnpm test && pnpm typecheck && pnpm lint && pnpm build`, `rm -rf .next`, `pnpm stack:reset`, `pnpm test:local`.** All pass.
- [ ] **Step 6: Commit.** "Test that opening community bookings is refused while the price limits or the host agreement are missing, alert the admin when an item opens again after the switch, and update the README and the 2B follow-ups."

---

## After the last task

- [ ] Grep every `supabase/migrations/20261207*.sql` for `drop function`, `drop constraint`, `drop index`, `delete` (any case, including "deleted"; an `on delete cascade` or `on delete set null` clause is allowed) and for an `update` without `where`; none may appear.
- [ ] Deploy as the README's new section says. Community bookings stay off until the owner has completed the checklist and the permit and insurance position (spec, "For the owner to check outside the build").
