# Marketplace stage 2B: follow-ups

What the reviews of stage 2B (booking rules) found and left unfixed. None of it blocks the release of 2B with community bookings off. The first two lists must be done before the switch they name is turned on.

Plan: `docs/superpowers/plans/2026-12-03-marketplace-stage-2b-booking-rules.md`.

## Before any car is set to request-first

A car can be set to "by request" whether or not community bookings are open, so these gate that setting on the business's own cars too.

- `releaseAfterClosedCheckout` ignores the errors of its failed/unpaid updates. On a passing database error the webhook is not retried, the payment row stays `processing` and the hold is kept. The admin's "Release hold" is the remedy meanwhile.
- With two live checkouts on one request, a Stripe expired-webhook or status-page sync of one can release the hold before the other is closed. Worst case is a late payment that confirms or is flagged for attention.
- The two-tabs cleanup marks the extra payment row expired even when the provider refused to close it (`src/lib/requests.ts`). An unclosed Billplz bill stays payable and is never checked again. Mark it expired only once the provider confirms.
- `request_unpaid` wording: "nothing was charged" while a payment is still processing, and "paid with the booking" on an unpaid request.
- No browser test presses "Pay now" on an accepted request through to the provider's callback.

## Before community bookings are switched on

Money to and from hosts:

- A host whose balance is negative disappears from Admin > Payouts. Add an "owes the platform" list; a host's cancellation penalty creates these routinely.
- The "never more than the earning" cap on a refund deduction is checked without a lock; two refunds at the same moment can both pass it.
- A Stripe refund that returned an error but went through later gets no deduction from the host's earning.
- A deduction can be written for a refund that failed at the same moment (the deduction reads the refund as pending, the failure webhook finds nothing to reverse).
- A crash between cancelling a bank-transfer refund and writing the reversal leaves the deduction in place with no trace and no way to retry from the screen.
- A reversal that keeps failing in the Stripe webhook is lost once Stripe stops retrying; only audit rows `host_ledger.refund_reversal_failed` record it. Email the admin.
- `host_earning.catch_up_failed` is an audit row only. Email the admin, or show it on Admin > Today.
- A host keeps the kept share of a late-cancelled booking when the admin later refunds that share by hand as goodwill: the deduction is offered only for returned bookings. Extend it to cancelled bookings that have an earning.
- A Stripe cancellation refund left pending by a crash counts as settled.
- A failed provider refund on a cancellation is never retried under the same key; twenty such rows fill the settle batch (oldest first, 20 per run).

Deadlines and cancellations:

- No admin email when the cron cancels a community booking.
- The deadline step takes 50 candidates per run; order them so a large backlog cannot starve.
- The renter's "refund" wording does not say rental versus service fee.

Hosts' actions:

- `refuseHandover` stores the refusal before the note; if the note fails the reason is lost from the pages for good.
- `decideDateChange`: the result of restoring a claimed request is not checked. A failed restore, or a crash between claim and move, leaves the request approved with the booking unmoved and hidden from the host.
- No unit tests for the host's cancel action (another host's booking, stale amounts).

The opening checklist:

- No test of the gate refusing on `limits` or on `agreement_host`.
- When an item opens again after the switch is on (agreement unpublished, presets invalid) nothing alerts the admin, and Admin > Today still says "Before opening".

## Later

- A pending cancellation request survives a direct cancel, and its decline email says the booking stays.
- A pending date-change request on a cancelled or picked-up booking stays pending; the renter's page keeps showing "awaiting decision".
- A throw in `ensureAgreementCurrent` after the booking has moved resets the request to pending. A second approval heals it.
- The admin's cancel has no guard against a stale total (it can only refund less than shown).
- Approving an old cancellation request sends two emails.
- The list of flagged hosts cannot be dismissed.
- "Can be marked after <a past time>" is shown when the no-show preview fails.
- The deadline note is shown on a hand-made booking, which the cron never touches.
- The quote page can show a paperwork deadline that is already past for a short-notice booking (the enforced one is later).
- A renter can read `cancellation_outcome` on their own booking row through the API (host earning, commission, penalty). No page shows it.
- A stored preset that fails `validatePresets` hides the rule on the car page; a stored policy without `tiers` would make `refundPct` throw. Neither is reachable through the admin form.
- `NO_SHOW_REASON` / `REFUSED_REASON`: the bilingual string is shown as the owner's note.
- `payable_host_entries` goes through the 1000-row limit; if ever truncated, a payout is refused with AMOUNT_CHANGED on every try. Aggregate per host in SQL.
- The host earnings page still decides what is payable by the web server's clock.
- A whole rental refunded in parts can leave the host a few sen (each deduction is rounded on its own).
- `supabase/manual/host_money_restrict.sql` should end with a `pg_constraint` select so whoever runs it sees the result.
- Reading handover notes swallows errors: an `admin_return_problem` email can go out with an empty note and is never corrected.
- A failed rollback in the host documents route (superseding a paper) ignores its own error.
- A failed upload leaves the driver in draft, because approval is withdrawn before the file is stored. The renter now has three hours and a reminder.
- The listing-change alert's wiring (`saveCar`, photo removal, the photo route) has no test.
- `handover_notes.booking_id` has no on-delete action: a booking's notes must be removed before the booking (the cleanup script does this).
- `pay_by` cap and the accept-side `too_late` have no test.
- A lost Stripe `async_payment_failed` webhook leaves a booking processing for ever; `reconcileExpiredHolds` lists 50 expired holds unordered; a stale `succeeded` event can overwrite a failed refund and email the renter. All three were there before 2B.
- Stripe needs about 33 minutes to expire a session; the copy and the calendar label "Checkout hold" do not say so.
- An admin's cancellation always settles a refund under the rule. Add "cancel without refund" if the owner wants it.
- The cron's caller gives up at 50 seconds while the route runs on; emails wait behind slow steps.
- Test hygiene: the end-to-end test's restores ignore errors; `money.spec.ts` (language switch, desktop) and the host date-change test (phone) each failed once on a cold local stack; the local Auth container once answered "invalid upstream response" during test setup.
- A paperwork reminder whose email failed to send still counts as "queued" for the 3-hour rule. Leave out rows with `status = 'failed'`.
- A renter with two things owing who finishes the later one can see the deadline go back to the older one, and be cancelled before the time their latest reminder named (a reminder of the older deadline was sent at least 3 hours before).
- A late reminder needed less than 3 hours before pickup is never followed by a cancellation: at pickup time the booking leaves the deadline step, and the no-show path applies.
- README, cron item 3: the list of moments a step becomes the renter's does not name the last driver's approval.
- An old image running between migration `20261205000100` and the new image stores a cancellation rule on bookings whose renters never saw it. Deploy the image straight after the migrations.
