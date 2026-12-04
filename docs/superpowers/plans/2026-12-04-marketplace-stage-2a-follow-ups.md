# Marketplace stage 2A: follow-ups

Stage 2A (money) is merged to `main`. This file lists what the reviews found and deliberately left for later. The plan is `2026-12-03-marketplace-stage-2a-money.md`; the design is in `docs/superpowers/specs/2026-12-03-community-marketplace-design.md`.

## Fix before community bookings are switched on (stage 2B)

- ~~**A host's earning is not reduced when a rental is refunded.** The admin enters a ledger adjustment by hand. Decide the rule and automate it.~~ Done in stage 2B: the refund form's "deduct from the host's earning" (on by default) writes the refund less its commission as a negative adjustment, keyed `refund-adjust:{refundId}`; a refund that is cancelled or fails gives it back (`refund-adjust-reversal:{refundId}`).
- ~~**Ledger and payout rows are deleted with their booking or host** (`on delete cascade` in `20261204000300` and `20261204000500`). Change to `restrict`, so a paid payout always reconciles.~~ Done in stage 2B as a hand-run script, `supabase/manual/host_money_restrict.sql` (the connector declines `DROP CONSTRAINT`). The cascade in `20261204000300` is on `renter_bank_details.user_id`, not a money row, and is left as it is.
- ~~**One failing booking stalls the batch** in `record_missed_host_earnings`.~~ Done in stage 2B (`20261205000410`): each booking is tried on its own; a failure is skipped, written to the audit log (`host_earning.catch_up_failed`, once per booking per day) and tried again after the other bookings.
- ~~**`/admin/payouts` lists payable entries on the app clock** while the database function uses its own clock. A payout can be refused with "amount changed" for no visible reason (it never overpays). There is no page refresh after that refusal.~~ Done in stage 2B (`payable_host_entries`, `20261205000420`, and a refresh after the refusal).

## Deposits and refunds

- **A cancelled refund shows as "Refund failed"** on the admin Today page and in booking labels. Use `isCancelledRefund` there.
- **A cancelled Billplz deposit refund on a cancelled booking is queued again within a minute** unless the deposit is held first. The page hints at this but does not enforce it.
- **A Stripe release refund that fails later** is retried by the catch-up step with no alert and no limit.
- **A partly refunded deposit whose cancellation release failed** leaves the remainder unreturned; the catch-up step skips it.
- **A deduction and a release refund can race.** The cap on what is left is checked in TypeScript; the database caps against the amount collected only.
- **Two formulas for "left to return"**: `depositLeft` and `refundable`.
- **A failure to schedule the release after a return** is logged only.
- **`holdAfterFailure` can overwrite an admin's hold reason** in a narrow race. `NOT_SETTLED` and `NOT_FOUND` are treated as permanent failures and show "Automatic refund failed".
- **Refunds created in the Stripe dashboard** default to the rental purpose, with no per-part cap.
- **The split between a hand-returned deposit and a refund** rests on the `deposit-refund:` key prefix.
- **`sync_refund_totals` errors are ignored** in `src/lib/payments.ts` (older than this stage).
- **`refund.requested` audit entries** always record the role "admin", even for system actions.
- **The deposit form** does not refuse "collected" on the server for an online deposit.

## Wording and display

- Renter page: "Paid with the booking" on an unpaid or expired booking; "problem at return" text for a deposit held after a failed refund; edge states past the release time; labels "Rental charge" and "Total".
- Admin: the "amount received includes fee and deposit" hint appears on bookings made before fees; "Rental charge is not paid" blocker wording; a negative "held" amount when a deposit is refunded on a booking never marked collected; the return dialog can say "Return RM0.00".
- `payNowNote` mentions the fee and deposit even when both are 0.
- Admin email says "Deposit", the site says "Refundable deposit".
- The settings error for a bad percentage mentions postcodes.
- `completeRefundAction` says "renter has been told" when the refund could not be re-read.
- English agreement clause 13 says "removed" where the Malay says "deleted", only to satisfy the production connector's word scan.
- Publishing the new agreement drafts while an unsigned booking with a deposit at pickup exists would misdescribe that booking.

## Tests and tooling

- `tests/db/money.test.ts` near line 953 lost its payout-note assertion; a hold release near line 485 is not in a `finally`; line 318 restores a hard-coded value; the refund-purpose tests depend on their order.
- No cross-check of the SQL fee rounding against `pct()` at 7.5%.
- No unit tests for `NOT_SETTLED`, `SETTLE_FAILED`, `nothing_left`, `already`, the two admin deposit actions, or the refund message mapping.
- `tests/e2e/money.spec.ts`: the guest test depends on the first test; the settings and income test sits in the refunds block; one unexplained transient failure on desktop.
- The Stripe checkout browser test cannot run locally, so the three Stripe line amounts are covered by unit tests only.
- The remote-test guard checks `SUPABASE_URL` only, not a hosted `E2E_BASE_URL`. The Playwright web server loads `.env.local` when `ENV_FILE` differs. The health loop fetch has no timeout.
- `scripts/cleanup-test-data.mjs --all` wipes every ledger and payout row and is untested.
- `done()` in `src/lib/deposit.ts` does not set `updated_at`.
- Duplicated helpers: `bookedBeforeFees`, the refund purpose labels, the purpose-label expression.

## Still open from stage 1

- ~~`handovers.problem_note` is readable by the renter through the API.~~ Done in stage 2B (`handover_notes`).
- The host review page shows a host's bank account number, as does the payouts page.
