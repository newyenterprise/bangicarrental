# Community marketplace: design

Date: 3 December 2026. Status: waiting for the owner's approval.

## What this is and why

Bangi Car Rental is a working rental site for one business with one bookable car. This design turns it into a marketplace where approved Bangi residents ("hosts") list their own cars and anyone, Malaysian or foreign, can rent them.

The owner wants four things from it:

- more cars to rent out without buying them
- income from a cut of every rental
- extra income for neighbours whose cars sit idle
- visitors arriving through KLIA, which is close to Bangi

## Goals

- A Bangi resident can apply, be approved, list a car, take bookings, hand the car over and get paid.
- A renter can find a specific car, see the full price before paying, and choose where to get it: the host's place, KLIA, or an address of their choice.
- A foreign visitor can book and pay by card with a passport and a licence valid in Malaysia.
- Rentals run from one day to several months.
- The platform always knows what each host is owed and what it has earned.

## Not in scope

- The platform running the cars. Hosts do every handover, cleaning and delivery themselves.
- Automatic payouts to hosts. Payouts are bank transfers the owner makes by hand.
- A partner insurance policy. It can come later.
- Hosts outside Bangi, a mobile app, GPS tracking, automatic card charging for monthly rentals.

## What would make this a failure

- A host can see a renter's MyKad, passport or licence images.
- A car is double-booked.
- The price a renter pays differs from the price shown before payment.
- Money owed to a host, or a deposit owed to a renter, is not tracked.
- The current site stops working for the business's own car while stages roll out.

## Constraints

- The Next.js version here differs from the usual one. Read the guides in `node_modules/next/dist/docs/` before writing code (see `AGENTS.md`).
- Every screen and email is in Malay and English.
- Times are Asia/Kuala_Lumpur. Money is whole sen.
- Database writes go through server code with the service role. Every action is written to the audit log.
- Billplz cannot refund through its API. A Billplz refund is a bank transfer the owner makes and records. Stripe refunds are automatic.
- Billplz cannot reserve money on a card without taking it.
- The database rule that one car cannot have overlapping bookings stays the single source of truth for availability.

## Approaches considered

**A. Grow the current tables (chosen).** `vehicle_models` becomes the list of car types, managed by the owner, with price limits. `vehicles` becomes each host's listing. A renter books a specific car. The booking engine, payment holds, e-signing and tests are kept. The business's own car gets the business as its host.

**B. Separate listing tables beside the old flow.** Each release carries less risk, but there are two booking systems to maintain forever. The owner chose to be a host like everyone else, so the old flow has no reason to survive.

**C. Rebuild from scratch.** Cleaner, but it throws away a tested booking engine.

The owner picked A.

## Decisions the owner made

| Topic | Decision |
|---|---|
| Who runs the cars | Hosts do everything |
| Who can host | Bangi residents; the owner approves each host and each car by hand |
| Rental length | Daily and monthly |
| Accepting bookings | The host chooses per car: instant, or request first |
| Price | The host sets it, inside limits the owner sets per car type |
| Cancellation | The host picks one of the owner's presets per car |
| KLIA | The host turns it on per car and sets the fee, up to the owner's cap |
| Delivery to an address | The renter can pick an address for delivery and for collection, for an extra fee, within a distance limit |
| Payments | Billplz (FPX) for locals, Stripe cards for people without a Malaysian bank |
| Payouts | The app tracks what hosts are owed; the owner pays by bank transfer |
| Platform income | A percentage off the host's earnings plus a service fee shown to the renter |
| Damage cover | The host's own insurance plus a deposit |
| Deposit | Paid online with the rental and held by the platform |
| Checking renters | The owner checks each renter once per account; hosts never see the documents |
| Monthly rentals | Pay each month through an emailed link |
| The business's cars | The business becomes a host like any other, at 0% commission |
| Identifying hosts | Legal name, MyKad number and a MyKad photo the owner checks; host terms accepted once; only the renter signs each agreement |
| Bookings added by hand | Removed. Every booking, including the business's, goes through the site |
| Renters' ID photos | Deleted 180 days after the renter's last rental ends, or when the licence expires |
| No-shows | Treated as a late cancellation under the car's preset |
| Service fee on the business's cars | Charged on every car, the business's own included |
| Deposit for the business's cars | Paid online with the rental, like every other car |

Everything below this table that is not in it is the designer's call. The owner can change any of it.

## How it works

### People

- A **host** is a user with an approved host record. Hosts are not a new role: a host can also rent, and admins stay admins.
- The host record holds a legal name, MyKad number, display name, phone, home address and postcode, bank account details for payouts, an optional commission rate of its own, and a status: applied, approved, rejected or suspended.
- The applicant uploads a MyKad photo and proof of address. An admin checks both. These files get the same protection as renters' documents and are never shown to renters.
- The applicant accepts the host terms once, when applying. The version accepted is recorded.
- The Bangi check: the postcode must be on a list in settings (43000 and 43650 to start), and an admin looks at the proof of address before approving.

### Cars

- **Car types** (today's models) keep name, seats and transmission, and gain a minimum and maximum daily rate and a maximum deposit. Only admins edit them.
- A **listing** (today's unit) belongs to one host and holds:
  - registration number and year (under 10 years old), colour, description, photos
  - daily rate and deposit, inside the car type's limits
  - a home location: address and map point, with pickup instructions
  - instant or request-first
  - a cancellation preset
  - KLIA delivery: on or off, and a fee each way
  - address delivery: on or off, a base fee, a fee per km, and a maximum distance
  - a preparation gap between bookings
  - documents: ownership grant, road tax and insurance, with expiry dates
  - a status: draft, waiting for review, listed, paused, rejected or suspended
- An admin approves each listing before it goes public.
- Road tax and insurance expiry:
  - The host is reminded 30 days before either expires.
  - A daily rental cannot be booked if it ends after either expiry date.
  - Once either has expired, the listing takes no new bookings and the car cannot be handed over. The host and admin are told.
  - A booking whose pickup arrives with the document still expired is cancelled as a host cancellation.
  - A monthly rental may run past an expiry date. The next month's payment link is not sent until the renewed document is uploaded.
- When a host or listing is paused or suspended, no new bookings are taken. Bookings already made go to the admin, who decides each one.
- The public sees the area only ("Seksyen 9, Bandar Baru Bangi"), never the registration number or exact address. The renter sees the exact address once the booking is ready for pickup.

### Finding and booking

- The home page lists cars, not models. Filters: dates, car type, seats, transmission, price, KLIA delivery, address delivery.
- A car page shows photos, the host's first name, the area, the price breakdown, the cancellation rule and, from stage 5, reviews.
- **Instant** cars work as today: pay, and the booking is confirmed.
- **Request-first** cars: Billplz cannot reserve money, so no money moves until the host says yes.
  1. The renter sends a request. The dates are held on the calendar.
  2. The host has 12 hours to accept or decline. No answer counts as a decline.
  3. On acceptance the renter has 12 hours to pay. If they do not, the dates are released.
  4. Both windows are settings, and both are cut short so they end before the pickup lead time.
- The booking gains its own field for the host's answer (not needed, waiting, accepted, declined, lapsed), separate from the four status fields it has today.

### Where the car changes hands

The renter chooses a place for pickup and, separately, a place for return:

1. **The host's location.** No fee.
2. **KLIA Terminal 1 or Terminal 2.** Offered when the host has turned it on. The fee is fixed per direction, set by the host up to the owner's cap (RM80 to start). The renter gives a flight number and arrival time. Meeting-point instructions for each terminal are in settings.
3. **An address the renter picks.** Offered when the host has turned it on.
   - The renter types an address in Malaysia and picks it from suggestions.
   - The server works out the road distance from the car's home location.
   - If the distance is over the host's limit, the option is refused and the message states the limit.
   - Fee per direction = the host's base fee + the host's per-km fee × distance, rounded up to a whole km.
   - The owner sets caps in settings for the base fee, the per-km fee and the distance (50 km to start).
   - Suggestions and road distance come from Google Maps Platform. If it is unavailable, address delivery is not offered for that quote; the app never guesses a distance.

The place, the distance and the fees are saved on the booking and do not change afterwards.

### Price

Shown to the renter before payment and saved on the booking:

- rental = days × the car's daily rate (long-stay discounts arrive in stage 4)
- service fee = renter fee % × rental (5% to start), on every car including the business's own
- delivery and collection fees, if chosen
- deposit
- **total paid online = rental + service fee + delivery fees + deposit**

For the host:

- commission = host commission % × rental (10% to start; a host can have its own rate, and the business has 0%)
- **host earnings = rental − commission + delivery fees**

The platform keeps the service fee and the commission. Delivery fees go to the host in full. Both percentages are settings and the values used are saved on each booking.

### Paying

- At checkout the renter picks FPX (Billplz) or card (Stripe). The choice is open to everyone; it does not depend on nationality.
- The deposit is charged in the same payment as the rental, for every car. Bookings made before stage 2 keep their deposit at pickup.

### Checking renters

- Drivers and their documents move from the booking to the account. A driver is checked once and reused for later bookings until the licence expires.
- A booking lists which of the account's drivers will drive, up to four as today.
- The pickup gate stays: paid, every driver approved with a licence valid to the end of the rental, agreement signed.
- Document photos are deleted 180 days after the account's last rental ends, or when the licence expires, whichever comes first. The approval ends with them, so a renter who comes back later uploads again. The agreement's clause on documents is reworded to match.
- Approvals given under the old per-booking check carry over to the renter's account.
- A booking that is still not ready when the existing verification deadline passes is cancelled by the app under the car's cancellation preset, as if the renter had cancelled at that moment.
- Foreign drivers (stage 3): nationality and licence country are recorded. A licence from outside Malaysia needs an international driving permit upload unless the country is in ASEAN. The reviewing admin can override.
- The host sees the driver's name, a "verified" mark and the last four characters of the licence number, and matches them against the physical licence at handover. Hosts get no access to document rows or files.

### Handover

- The host, not the admin, records pickup and return: mileage, fuel, notes and at least four photos each time. Admins can still do it.
- At return the host can tick "there is a problem" with a note. That stops the deposit from being released and sends the booking to the admin.
- If the host cannot hand the car over because the person or licence does not match, the host records that and the booking goes to the admin, who chooses between the no-show rule and a full refund.

### Deposit

- With no problem flagged, the deposit becomes refundable 48 hours after return.
- Stripe deposits are refunded automatically. Billplz deposits go into the admin's refund queue; the renter enters bank details on the booking page and the admin records the transfer.
- An admin can deduct from the deposit using today's deposit ledger. A deduction awarded to the host is added to the host's earnings.

### Cancelling

- Three presets, with numbers editable in settings, and the rule in force saved on each booking:
  - Flexible: full refund up to 24 hours before pickup, none after.
  - Moderate: full refund up to 3 days before, 50% after.
  - Strict: full refund up to 7 days before, 50% up to 3 days before, none after.
- The renter cancels on their own; the app works out the refund.
  - The percentage applies to the rental price only.
  - The deposit and any delivery fees always come back.
  - The service fee comes back only with a full refund; otherwise the platform keeps it.
  - The part of the rental that is kept is treated like a rental: the host earns it, less commission. It becomes payable at the cancellation.
- No-show: once the host has waited 2 hours past the pickup time, the host can mark a no-show. It is handled as a cancellation at the preset's last tier.
- When a host cancels, the renter gets everything back, and the host is charged a penalty (RM50 to start) against their earnings. Three host cancellations in 90 days flags the host for the admin.
- Date-change requests stay as messages, now decided by the host.

### Host earnings and payouts

- A ledger per host records every earning, penalty, deposit award, adjustment and payout.
- An earning becomes payable when the car is returned. For monthly rentals, each month becomes payable when that month ends.
- An admin page shows each host's payable balance and bank details. The admin pays by transfer, enters the reference, and the app marks the entries paid and emails the host. Weekly is the intended rhythm; the app does not enforce it.
- A negative balance carries forward.
- Hosts see their statement: per booking, per payout.

### Agreement

- One published template per language stays, written by the owner. Hosts do not write their own.
- The parties become the host (as owner of the car) and the renter, with the platform named as the service that connects them. The template gains the host's legal name.
- Only the renter signs each agreement. The host is bound through the host terms.

### Screens

- **Host area** (`/host`): apply, my cars, calendar and blocked dates, bookings (accept, decline, handover), earnings and payouts, bank details.
- **Admin area**: gains host applications, listing approvals, payouts, the refund queue and the new settings. Existing pages cover all hosts, with a filter by host.
- **Removed from the admin area**: adding a booking by hand and recording a cash payment. Hosts and admins can still block dates. Past bookings made by hand stay as records.
- **Emails**: a "host" recipient joins "admin" and the renter. New emails cover applications, listing reviews, booking requests and answers, new bookings, payouts and monthly payment links.

### Database access rules

- A host can read their own host record, their own listings, and bookings, handovers and ledger entries for their own cars.
- A host can never read documents, drivers' ID numbers or other hosts' data.
- A public view exposes only the safe fields of listed cars.
- Tests in `tests/db` must prove each of these.

### Existing data

- A host record is created for the business with 0% commission. The existing Serena unit is assigned to it and takes the model's current rate and deposit.
- The preview models stay as car types with no cars.
- Existing bookings get the business as host and zero fees. The `BCR-` reference prefix stays.
- The pickup area and instructions in settings move to the business's listing.

## Stages

Each stage gets its own build plan and ships on its own.

1. **Hosts and listings.** Removing bookings added by hand, host applications and approval, listings and their approval, car pages and search by car, the host area, handover by hosts, checking renters per account, the access rules, moving existing data. Community cars stay unbookable behind a setting until stage 2 ships.
2. **Money.** Built as two plans. 2A: service fee and commission, deposit paid online, the ledger and payouts, the refund queue. 2B: cancellation presets and self-service cancelling, host penalties, no-shows, request-first booking, and the fixes needed before community bookings open.
3. **KLIA, address delivery and foreign renters.** The three handover places with their fees, flight details, nationality and permit checks, the open choice of FPX or card.
4. **Monthly rentals.** See below.
5. **Trust.** Reviews and damage claims. See below.

Hosts can be invited once stage 2 is live.

### Stage 4: monthly rentals

- A listing can accept monthly rentals. The host sets a weekly discount (7 days or more), a monthly discount, an optional mileage cap per month and a fee per km over the cap.
- The renter picks a start date and 1 to 12 months. A month is 30 days. The whole term is held on the calendar.
- At booking the renter pays the first month, the service fee, delivery and the deposit.
- For each later month, a payment link is emailed 7 days before the month starts, with reminders. It is due before the paid month ends.
- If it is unpaid by then, the rental ends at the end of the paid month, the remaining months are released, the host and admin are told, and the car is due back. Days kept beyond that are charged at the daily rate from the deposit.
- The renter can end the rental at the end of any paid month. Paid months are not refunded.
- Service fee and commission apply to every month.
- Kilometres over the cap are worked out from the handover readings at return and taken from the deposit.

### Stage 5: reviews and damage claims

- After return, the renter and the host each have 14 days to give 1 to 5 stars and a comment. Both appear when both are in or the 14 days end. Car pages show the car's reviews; hosts see a renter's rating on a request.
- A host files a claim within 48 hours of return with photos and an amount. The renter has 48 hours to answer. The admin decides, and any award comes out of the deposit. Amounts above the deposit are between the host and the renter under the agreement; the app only records them.

## Left to the builder

- Table and column names, and how migrations are split.
- Page layout, wording of screens and emails.
- The exact Google Maps calls and how results are cached.
- How each stage is tested, beyond the access-rule tests required above.

## For the owner to check outside the build

- **Permit and insurance.** Renting out a car for self-drive in Malaysia generally needs a hire-and-drive permit from APAD, and private car insurance usually excludes paid rental. Confirm how this applies to a peer-to-peer platform before inviting hosts.
- **Foreign licences.** Confirm the permit rule above with JPJ.
- **Money held for others.** Deposits and host earnings sit in the business's account until paid out. Ask an accountant how to hold and report them, and whether service tax applies to the fees.
- **Agreement wording.** Have a lawyer review the new template, since the host is now a party.
- **Google Maps.** Needs a billing account and an API key.
