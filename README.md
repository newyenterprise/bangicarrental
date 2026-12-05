# Bangi Car Rental

Bilingual (Bahasa Melayu / English) car rental site for **bangicarrental.my**. It started as one company renting out its own cars and is turning into a community marketplace: approved Bangi residents, called **hosts**, list their own cars, and the company's own car is simply a host that belongs to the business (no account, 0% commission). The site has a public catalogue and booking in MYR, a renter account ("Tempahan saya") with saved drivers, a host area and an owner admin dashboard.

**Where this is:** stages 1 and 2A of the marketplace (hosts and listings, then the money). Hosts can apply, be approved and list cars, and hand cars over. Every new booking pays a service fee and the deposit online, hosts earn the rental less a commission, and the owner pays hosts and makes bank refunds by hand (see [Money](#money)). Community cars are shown but cannot be booked until the owner switches on `community_bookings_enabled` (see [Hosts and listings](#hosts-and-listings)). Self-service cancelling is a later stage.

- **Stack:** Next.js 16 (App Router, TypeScript, Tailwind 4), Supabase (Postgres, Auth, private Storage, RLS), Billplz (FPX and cards, primary) with Stripe Checkout as a backup payment provider, Resend, Docker on Coolify.
- **Time zone:** all rental times are Asia/Kuala_Lumpur. Timestamps are stored with time zone; money is stored as integer sen.
- **Design reference:** `design/Bangi-Car-Rental.html`. The three vehicle illustrations in `public/vehicles/` come from it.

## How it fits together

| Area | Where |
|---|---|
| Public site, car pages, booking, payment return | `src/app/(site)` |
| Renter dashboard and saved drivers | `src/app/(site)/bookings`, `src/app/(site)/account` |
| Host area: apply, my cars, bookings, calendar, handover | `src/app/host` |
| Admin dashboard (today, bookings, calendar, hosts, listings, fleet, agreement, settings) | `src/app/admin` |
| Billplz callback and Stripe webhook, scheduler, health, private file links, host uploads | `src/app/api` |
| Host and listing rules (postcode check, price limits, review) | `src/lib/host` |
| Business rules (pricing, holds, payments, refunds, deposit) | `supabase/migrations/*_functions.sql`, `*_vehicle_booking.sql` |
| Access rules (RLS) and storage buckets | `supabase/migrations/*_rls.sql`, `*_storage.sql` |
| Copy in both languages | `src/lib/i18n/ms.ts`, `en.ts` |

Key rules, all enforced in the database:

- **One occupancy table** holds checkout holds, paid bookings and admin blocks. An exclusion constraint makes overlapping periods for the same physical car impossible, even under concurrent requests. Periods are half-open, plus the car's own turnaround time (`vehicles.prep_buffer_minutes`, set on each car), for checkout holds, payments and an admin moving a booking alike.
- **Prices and availability are derived on the server.** A partial 24-hour period rounds up to a full day. The accepted quote is stored on the booking, so later rate changes never alter it.
- **A booking is only marked paid** by a signature-verified provider callback (Billplz X Signature, or the Stripe webhook) or by the server asking the provider directly. Replayed or out-of-order events are harmless. A late payment for a car that is no longer free is recorded, flagged for the admin and never confirmed.
- **A booking is for one specific car.** Price, deposit and the host are read from that car when the quote is made and stored on the booking, so later changes never alter it. The car must be `listed`, its host approved and its road tax and insurance in date.
- **Renters can only read their own records** (RLS). Every write goes through server code. Identity documents, signed agreements, host papers and condition photos are in private buckets and are only reachable through 60-second links issued after an ownership check.
- **Hosts never see a renter's identity documents.** A host reads their bookings only through the views `host_bookings` and `host_booking_drivers` (driver name, a verified mark and the last four licence characters).
- **Renters are checked once per account.** A driver and their documents belong to the renter's account (`/account/drivers`), are approved once by the admin, and are linked to each booking; a later booking with the same approved driver needs no new check. Approval lapses when the licence expires before the rental ends, and documents are deleted after the retention period (Admin > Settings).

## Hosts and listings

1. **Apply** at `/host/apply` (any signed-in user): details, MyKad and bank details, documents and acceptance of the host terms. The home postcode must be in the Bangi list (`host_postcodes` in `app_settings`, default 43000 and 43650).
2. **The admin decides** in Admin > Hosts: approve, reject or suspend, with a reason. The host is emailed in their own language.
3. **An approved host lists a car** at `/host/cars/new`: car type, registration number, year (not older than `max_vehicle_age_years`, default 10), photos, grant, road tax and insurance with their expiry dates, daily price and deposit. For a community host the price must be inside the limits set for the car type in Admin > Fleet (the business sets its own). The host sends it for review.
4. **The admin approves the car** in Admin > Listings. Only a `listed` car of an approved host is shown to the public and can be booked. A host can pause a car; changing what a listed or paused car is (or its papers) sends it back for review. The admin can suspend a car or a host at any time.
5. **Handover.** The host (or the admin) records odometer, fuel and at least 4 condition photos at pickup and return, or records that the car could not be handed over. A car whose road tax or insurance has expired cannot be handed over and cannot be quoted.
6. **Expiry reminders.** The scheduled task emails the host 30 days before a car's road tax or insurance runs out (once per car, paper and date; the business's reminders go to the admin alert address) and emails the admin when a listed car's paper has expired. The car stays listed but is refused for new bookings and pickups until the date is updated.

The business's own car is a host row with `is_business = true`. It is added and edited by the admin in Admin > Listings ("Car for the business") and does not wait for the community switch.

**`community_bookings_enabled` (Admin > Settings):** while off (the default), community cars are shown as "opening soon" and the database refuses to book them (`COMMUNITY_CLOSED`); the business's cars are always bookable. Keep it off until the checklist is complete and the owner has confirmed the permit and insurance position (see [Opening community bookings](#membuka-tempahan-komuniti--opening-community-bookings)); the switch refuses to turn on while a checklist item is open.

**Routes:** `/host` (my cars), `/host/apply`, `/host/cars/new`, `/host/cars/[id]`, `/host/bookings`, `/host/bookings/[id]`, `/host/calendar`, `/host/settings`; uploads at `/api/host/documents`, `/api/host/vehicle-photos` and `/api/handover-photos`. The host area is `noindex`; every page checks that the signed-in user is an approved host and sees only their own rows (RLS).

**Admin pages:** Today shows host applications and listings waiting, and upcoming bookings on cars that are paused, suspended, have expired papers or whose host is suspended (and bookings where the host could not hand the car over). Bookings and Calendar can be filtered by host. Fleet manages car types and their price limits; Listings manages every car; Agreement manages the templates.

## Money

**What a renter pays, all online in one payment:** the rental, a service fee (a percentage of the rental) and the security deposit. Each booking stores the percentages it was made with, so changing a setting affects only bookings made afterwards. Bookings made before the fees keep their old terms: the rental alone, the deposit taken in person.

**What the host earns:** the rental less the platform's commission. The business's own car has no commission and is not paid out (it is the business's own money). Platform income is the service fee plus the commission of rentals that have been returned; Admin > Today shows it for the current month (Kuala Lumpur time).

**Settings** (Admin > Settings > Community hosting, with the allowed range):

- `renter_fee_pct`, the renter's service fee as a percentage of the rental (0 to 30, default 5).
- `host_commission_pct`, the commission taken from a community host's rental (0 to 50, default 10). A host row can carry its own rate, which wins.
- `deposit_release_hours`, the hours after a confirmed return before an online deposit is returned automatically (0 to 720, default 48).

**When the deposit comes back:** once the host or admin confirms the return with no problem flagged, the scheduled task returns the deposit after `deposit_release_hours`. A cancelled booking's deposit is due back at once (the rental and service fee are still refunded by hand). A return with a problem holds the deposit until the admin releases it, less any deduction (which can be passed on to the host); why it is held is kept in the audit log, which only admins read. A deposit refund that fails for good is held, the admin is emailed and Admin > Today lists it. Each scheduled run also gives a release time to any returned or cancelled booking's deposit that nobody is returning (no release time, not held, no deposit refund pending or paid).

**Keep `community_bookings_enabled` off until the checklist is complete and the owner has confirmed the permit and insurance position** (see [Opening community bookings](#membuka-tempahan-komuniti--opening-community-bookings)). A rental refund on a returned community booking can be deducted from the host's earning (a box on the admin's refund form, ticked unless the admin unticks it) and is given back to the host if the refund is cancelled or fails. Ledger rows are removed with their booking or host (`on delete cascade`) until `supabase/manual/host_money_restrict.sql` has been run, which makes the database refuse instead.

**Refunds and payouts are paid by hand.** A refund of a Billplz or cash payment is a bank transfer: it waits in the refund queue at `/admin/refunds` (the renter is asked for bank details at `/account/bank`), and the admin records the transfer's reference once it is made, or cancels it with a reason (it is kept as cancelled and no longer counts; a deposit that is not held is then scheduled to be returned again, so hold it first to keep it). Stripe refunds go back to the card by themselves. A host's earning is recorded when the car is returned; `/admin/payouts` lists the hosts owed money, and the admin records each bank transfer with its reference, which marks what it paid. Admin > Today counts the refunds and hosts waiting.

**Trying it locally** (Docker Desktop and the Supabase CLI; never touches the hosted project):

```bash
pnpm stack:start   # starts the local stack and writes .env.rehearsal
pnpm stack:reset   # rebuilds its database from supabase/migrations
pnpm test:local    # integration test and browser tests against it
pnpm stack:stop    # stops it and throws its data away
```

Two traps: `pnpm test:local` deletes the `.next` folder itself before it starts its dev server (a leftover production build can make the new one misbehave: endless reloads, aborted requests, sign-in timeouts), and runs that server with Turbopack's cache off (`DEV_FILESYSTEM_CACHE=off`, read by `next.config.ts`: the cache's background compaction stalled pages for 10 to 30 seconds and failed browser tests on timeouts, and a cache left by an earlier run was seen to make the next server recompile after every request, until `.next` was deleted), so every run compiles from cold; and do not run `pnpm typecheck` or `pnpm build` while `pnpm test:local` is running (they rewrite `.next` under its dev server, which reloads every page in a loop and fails the browser tests).

## Local setup

Requirements: Node 22+, pnpm 10, a Supabase project for Bangi Car Rental. Docker is not needed locally.

```bash
pnpm install
cp .env.example .env.local      # then fill in the values (see comments in the file)
pnpm db:push                    # applies supabase/migrations to the linked project (see below)
pnpm dev                        # http://localhost:3000
```

For local development set `APP_URL=http://localhost:3000` and, if you have no Resend key yet, `EMAIL_DELIVERY=log`.

## Supabase

1. Create a **dedicated** project (region Singapore is closest). Never point this app at another product's project.
2. Apply the migrations, in order, with the Supabase CLI:
   ```bash
   supabase link --project-ref <project-ref>
   pnpm db:push
   ```
   The migrations create the schema, functions, RLS policies, storage buckets and starting data: three car types (Serena bookable, Vellfire and Alphard as previews), the business host with one Serena listed under it, and draft agreement templates. They create no customers, bookings or admin accounts.
3. **Authentication > Sign In / Providers > Email:** keep email enabled, set the OTP length to **6** and turn off "Confirm email" double opt-in prompts if shown. Signing in is by a 6-digit code; a password is an optional extra (see below).
4. **Authentication > Emails > Templates:** paste each file in `supabase/templates/` into the template named in its first lines, with the subject given there (Confirm sign up, Magic link or OTP, Invite user, Change email address, Reset password, Reauthentication). Each shows the 6-digit code (`{{ .Token }}`) first, with a link to `/auth/confirm` as a fallback. The security notifications can stay off.
5. **Authentication > Emails > SMTP Settings:** add Resend as custom SMTP (host `smtp.resend.com`, port `465`, user `resend`, password = Resend API key, sender on your verified domain). The built-in Supabase mailer is rate-limited and only delivers to project members, so real renters cannot sign in until this is done.
6. **Authentication > URL Configuration:** Site URL `https://bangicarrental.my`; add redirect URLs `https://bangicarrental.my/**` and `http://localhost:3000/**`.
7. Copy the project URL, the anon/publishable key and the service-role key into the environment variables.

**Migration history on the production project:** the first setup was applied through the Supabase connector (and `supabase/manual/release_and_cancel.sql` by hand), so the versions recorded in the project do not match the file names in `supabase/migrations`. Before the first `pnpm db:push`, mark the existing files as applied: `supabase migration repair --status applied 20261120000100 20261120000200 20261120000300 20261120000400 20261120000500`, and mark the connector-created versions shown by `supabase migration list` as reverted.

The money migrations of stage 2A (`20261204000100` to `20261204000700`: fees, the charge total, refund purposes and bank details, deposit release, the host ledger, the agreement drafts, and the money fixes from the final review) are all additive and contain none of those statements, so the connector accepts them. They must be deployed in the order under [Deploying the money release](#deploying-the-money-release-stage-2a-in-this-order). The marketplace migrations (`20261203000100` to `20261203000900`) were applied the same way on 3 December 2026, through the Supabase connector, so add those nine versions to the `repair --status applied` list as well. The connector refuses SQL that contains `DROP FUNCTION`, `DROP CONSTRAINT`, `DROP INDEX` or `DELETE`, so those few statements are collected in `supabase/manual/marketplace_stage_1_cleanup.sql`: run that file once in the Supabase SQL editor. A safety copy of the tables as they were before the migrations is in the database schema `backup_pre_marketplace`; drop it once the release has settled.

**Scripts in `supabase/manual/` are run by hand** in the Supabase SQL editor, never by `pnpm db:push` or the connector, because they hold statements the connector declines. Each says at the top when to run it and is safe to run again. The local stack and the tests never run them.

| File | When |
|---|---|
| `release_and_cancel.sql` | Once, with the first setup (see above). |
| `marketplace_stage_1_cleanup.sql` | Once, after the marketplace migrations (see above). |
| `host_money_restrict.sql` | Once, after the stage 2B migrations and before community bookings are opened. Host ledger entries and payouts then stop a booking or host from being removed (they were removed with it), so a paid payout always adds up. `scripts/cleanup-test-data.mjs` removes test data's ledger rows first, so it works before and after. **Check the foreign keys on production before and after running it:** `select conname, confdeltype from pg_constraint where conrelid in ('host_ledger'::regclass,'host_payouts'::regclass) and contype='f'`. Before, the keys to `hosts` and `bookings` show `c` (cascade); after, they show `r` (restrict), and no other key has changed. |

**At the stage 2B release** (the booking rules), `host_money_restrict.sql` is the only hand-run file; when to run it is step 6 of [Deploying the booking-rules release](#deploying-the-booking-rules-release-stage-2b-in-this-order). `release_and_cancel.sql` and `marketplace_stage_1_cleanup.sql` were run at the first setup and the marketplace release; run them only if they are not yet run on that project (they are safe to run again).

New tables added later get no API access by default only if you keep the pattern in `*_rls.sql`: enable RLS, revoke from `anon`/`authenticated`, grant `select` where needed.

**Migrations added for the marketplace** (all in `supabase/migrations`, run in file order):

| File | What it does |
|---|---|
| `20261203000100_remove_manual_bookings` | Removes adding bookings by hand (`create_manual_booking`). Old manual records still load, and one that is confirmed but unpaid can still be marked paid in cash (Admin > Bookings > Record cash payment). |
| `20261203000200_hosts` | `hosts` and `host_documents`, host settings (`community_bookings_enabled`, `host_postcodes`, host terms, maximum car age), the `host-documents` bucket, and the business host. |
| `20261203000300_listings` | Listing columns on `vehicles` (host, status, area, address, pickup instructions, road tax and insurance dates), `vehicle_photos`, `bookings.host_id`, the `public_vehicles` and `host_bookings` views, price limits on car types. Existing cars move to the business; a car is `listed` only if it was active **and** its car type was Bookable, every other car is `paused`. |
| `20261203000400_vehicle_booking` | `quote_vehicle`, `vehicle_is_available` and `create_vehicle_hold` book one specific car (it must be listed, its host approved and its papers in date), and `record_payment_success` tells the host. |
| `20261203000500_drop_model_booking` | Drops the per-car-type booking functions and extends `public_vehicles`. |
| `20261203000600_account_drivers` | Drivers and their documents move to the renter's account, linked to bookings through `booking_drivers`; `host_booking_drivers` view; new access rules and payment-success logic. Existing approved drivers show as approved on their owner's account: each renter's own driver is their newest approved driver, or their newest driver when none is approved. |
| `20261203000700_handover_steps` | Odometer, fuel, photos and "could not hand over" for hosts. |
| `20261203000800_agreement_host_drafts` | Adds one new **draft** agreement per language that names the host (see below). Publishes nothing and changes no existing template. |
| `20261203000900_final_fixes` | `move_booking` uses the car's own turnaround time; `public_vehicles` shows the business's whole name as its cars' host. |

`app_settings.rates_confirmed` and `deposit_confirmed` stay in the database but nothing reads them any more (the launch checklist uses price limits per car type instead, as a community item).

**Deploy order matters for the 20261203 migrations.** Unlike earlier releases, they remove functions (`create_manual_booking`, `create_booking_hold`, `model_is_available`, `quote_rental`) and replace access rules (the driver, document and decision policies, and the `public_vehicles` view) that the previous image still uses. Between `pnpm db:push` and the new image going live, booking, driver and admin pages of the old image fail. Run `pnpm db:push` and deploy the new image straight after, outside busy hours, and take a database backup first (Supabase > Database > Backups).

**Password sign-in (optional):** in Authentication > Sign In / Providers > Email, set the minimum password length to **8** and password requirements to "Lowercase, uppercase letters, digits and symbols". Keep "Confirm email" on. The site applies the same rules itself, and only accepts passwords set on its Account page after the email has been verified.

## First admin

There is no default or shared admin password. Sign-in is a one-time 6-digit code sent by email (or the optional password above); the admin role is a flag in the database that only the service role can set.

```bash
pnpm admin:grant owner@yourdomain.com     # run once, from a trusted machine with .env.local filled in
```

Then open `/sign-in`, enter that email and the code. Admins land on `/admin`. To remove the role: `pnpm admin:grant owner@yourdomain.com --revoke`.

Alternative without the script (Supabase SQL editor), after the person has signed in once:

```sql
update public.profiles set role = 'admin'
where id = (select id from auth.users where email = 'owner@yourdomain.com');
```

## Tests

| Command | What it checks | Needs |
|---|---|---|
| `pnpm typecheck` | TypeScript | nothing |
| `pnpm lint` | ESLint | nothing |
| `pnpm test` | Unit tests, plus the real migration files run in an embedded Postgres: overlap prevention, abandoned checkout release, duplicate payment events, late payments, refunds, deposit ledger, host and listing rules, per-account drivers, the agreement drafts, RLS for renters and hosts | nothing |
| `pnpm stack:start` | Starts a local Supabase stack in Docker (database, Auth, Storage, API, mail catcher; the first run downloads the images) and writes `.env.rehearsal` (git-ignored, see `.env.rehearsal.example`) | Docker Desktop, the Supabase CLI |
| `pnpm stack:reset` | Rebuilds the local database from `supabase/migrations` (run it after adding a migration) | the stack running |
| `pnpm test:local` | The integration test (concurrent customers, real Auth sessions, private Storage) and all browser tests at phone and desktop widths in both languages, against the local stack. It starts its own dev server on port 3100 from `.env.rehearsal` alone, and refuses to run if `SUPABASE_URL` is not a localhost address or the port is taken. Opt-in tests (sign-up, Stripe checkout) stay skipped. With arguments it runs only those browser tests: `pnpm test:local tests/e2e/host.spec.ts --project=phone`. The dev server's output goes to `bangicarrental-dev-server.log` in the system temp folder | the stack running (+ `pnpm exec playwright install chromium` once) |
| `pnpm stack:stop` | Stops the local stack and throws its data away | nothing |
| `RUN_SUPABASE_TESTS=1 pnpm test:integration` | The integration test alone, against whichever project `ENV_FILE` names (default `.env.local`). It refuses a `SUPABASE_URL` that is not local unless `ALLOW_REMOTE_TESTS=1` is also set. Prefer `pnpm test:local` | the settings file with Supabase keys |
| `pnpm test:e2e` | Browser tests alone, against a running app and the project in `ENV_FILE` (default `.env.local`). It refuses a `SUPABASE_URL` that is not local unless `ALLOW_REMOTE_TESTS=1` is also set. Prefer `pnpm test:local` | running app + Supabase (+ `pnpm exec playwright install chromium` once) |
| `pnpm build` | Production build | nothing |

After pulling the places release (stage 3), run `pnpm stack:start` once: it rewrites `.env.rehearsal` with `MAPS_FAKE=1`, and an older `.env.rehearsal` leaves the maps off in the local tests.

The browser tests include the full renter and admin journey (`tests/e2e/journey.spec.ts`). Point them at a deployed site, only when you mean to write test data to that project, with `ALLOW_REMOTE_TESTS=1 E2E_BASE_URL=https://bangicarrental.my pnpm test:e2e`; that is more reliable than the dev server, which reloads pages while compiling. A real Stripe test-mode payment is opt-in: `RUN_STRIPE_CHECKOUT=1 pnpm exec playwright test tests/e2e/checkout.spec.ts --project=desktop`.

Tests only create `*@example.test` records. Remove them with `pnpm cleanup:test-data` (dry run: prints what it would remove) then `--confirm`. The script reads `ENV_FILE` (default `.env.local`) and refuses to run unless the project is a local stack: use `ENV_FILE=.env.rehearsal pnpm cleanup:test-data` for the local stack, or add `--remote` to every command to run it against a hosted project such as production (as in the launch checklist below). For the test accounts it removes, in this order: the photos and papers of their cars and their own host papers (files, then rows), the bookings made with a test email, the blocks on their cars, their cars, their host records, the identity documents stored under their account (`renter-documents/{owner_id}/...`), the car types the browser tests created (slug starting `e2e-`), their drivers (with the drivers' document rows and review decisions), emails still queued for a test address, and finally the accounts. Money records go with their owners and are counted in the summary: refunds and host earnings with their booking, a host's ledger entries and payouts with the host record, and bank details for refunds with the account. `--all` also empties the host ledger and every payout. Bookings go before cars because a car cannot be deleted while a booking uses it, and drivers before accounts because a driver names the (test) admin who reviewed it. The audit log is kept unless `--all` is given. Each step is checked: on the first failure the script stops, prints what it removed so far and exits with a non-zero code; fix the cause and run it again. The business's cars, real hosts and real accounts are never touched.

## Payments

**Billplz (primary).** Create a collection, enable **X Signature**, and set `BILLPLZ_API_KEY`, `BILLPLZ_COLLECTION_ID` and `BILLPLZ_X_SIGNATURE_KEY`. `BILLPLZ_SANDBOX=true` (the default) uses the sandbox account; use `false` only with production keys. Bills call back to `https://bangicarrental.my/api/billplz/callback`. Billplz refunds are made by hand. The primary provider is chosen in Admin > Settings. When the other provider is configured in the same mode (test or live), the renter picks FPX (Billplz) or card (Stripe) at checkout and only that one is tried: if it fails the renter is told and can pick the other, it is never switched silently. With one provider configured there is no choice. The two are never mixed across test and live modes.

**Stripe (backup).** Set the Stripe keys below to enable it.

### Stripe test mode

1. In the Bangi Stripe account (Malaysia, MYR), switch to **Test mode** and copy the secret key (`sk_test_...`) into `STRIPE_SECRET_KEY`.
2. **Developers > Webhooks > Add endpoint:** `https://bangicarrental.my/api/stripe/webhook`, events:
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`, `refund.created`, `refund.updated`, `refund.failed`.
   Copy its signing secret (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`.
3. Local webhooks: `stripe listen --forward-to localhost:3000/api/stripe/webhook` and use the secret it prints.
4. Test card `4242 4242 4242 4242`, any future expiry, any CVC. FPX appears in Checkout when it is enabled under **Settings > Payment methods**.

While a test key is configured the site shows a yellow "test mode" banner and bookings are open so the journey can be rehearsed. With a live key, checkout stays closed until the launch checklist is complete **and** "Enable live payments" is switched on in Admin > Settings.

## Google Maps (address delivery)

A car can be delivered to the renter's address and collected from it for a fee per km of road distance. The server asks Google for the address suggestions (Places API (New)), finds a car's address on the map when the host turns delivery on (Geocoding API) and measures the road distance for every quote and every booking (Routes API: distances are never cached, so each quote is a paid call). No Maps script runs in the browser and the key is never sent to it.

1. In the Google Cloud console, in a project with billing on, enable **Places API (New)**, **Geocoding API** and **Routes API**.
2. **APIs & Services > Credentials > Create credentials > API key.** Restrict it: under *API restrictions* allow only those three APIs, and under *Application restrictions* choose *IP addresses* and enter the server's public IP address.
3. Add it in Coolify as the runtime secret `GOOGLE_MAPS_API_KEY` and redeploy. Admin > Settings > Handover places then shows address delivery as available.
4. **Cap the cost.** Under **APIs & Services > Places API (New) / Geocoding API / Routes API > Quotas & System Limits**, lower each API's requests per day to what the business needs (for example 1,000 a day for each to start; raise it as bookings grow). Then under **Billing > Budgets & alerts**, create a budget for the project (for example RM100 a month) with email alerts at 50%, 90% and 100%. The site already limits how often one visitor can ask for suggestions and prices (30 suggestions and 20 priced addresses a minute), but that is counted in each server's memory: the daily quotas and the budget alert are the backstop if someone gets round it. The limits count a visitor by Cloudflare's `cf-connecting-ip` header only when the connection that reached our proxy came from one of Cloudflare's own addresses (`src/lib/cloudflare-ips.ts`, copied from <https://www.cloudflare.com/ips-v4> and <https://www.cloudflare.com/ips-v6> on 2026-12-05; refresh the list if Cloudflare publishes new ranges). That connection is the last hop of `x-forwarded-for`, which Traefik appends; otherwise the visitor is counted by that address, so a script that reaches the server directly, or sends its own `X-Real-Ip` or `X-Forwarded-For`, cannot get round them. The `trustedIPs` of coolify-proxy's entrypoints must stay Cloudflare-only for this to hold.

Without the key, address delivery is simply not offered: a car cannot turn it on (its address cannot be found), the car pages do not list it, and a quote never guesses a distance. KLIA pickup and return does not need the key. `MAPS_FAKE=1` (a fixed list of made-up Malaysian places, for the local stack and its tests) is ignored when a key is set and must never be set in production.

## Coolify deployment

The image is a multi-stage build of the Next.js standalone output (`Dockerfile`). The container is stateless; all data and uploads live in Supabase.

**Environment variables:** none are needed at build time. All values in `.env.example` are runtime variables: add them in Coolify > Application > Environment Variables and leave "Build Variable" unticked. Secrets: `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RESEND_API_KEY`, `CRON_SECRET`, `GOOGLE_MAPS_API_KEY`.

**Application settings**

| Setting | Value |
|---|---|
| Source | `https://github.com/newyenterprise/bangicarrental`, branch `main` |
| Build pack | Dockerfile (`/Dockerfile`) |
| Port | `3000` |
| Domains | `https://bangicarrental.my,https://www.bangicarrental.my` (the app redirects `www` to the bare domain) |
| Health check | `GET /api/health`, host `127.0.0.1` (not `localhost`, which resolves to IPv6 inside the container), port 3000, expect 200 |

**Scheduled task** (Coolify > Application > Scheduled Tasks): name `tick`, frequency `* * * * *`, command `node cron-tick.mjs`. It runs inside the app container and calls `/api/cron/tick` with `Authorization: Bearer $CRON_SECRET`. Each run marks requests the host did not answer in time as lapsed, releases expired checkout holds (after closing and re-checking the payment with the provider; this also ends an accepted request whose renter did not pay within the payment window), cancels the paid bookings whose renter has not finished verification by the deadline (the verification deadline setting, but at least 3 hours after payment; the renter gets one reminder email in the last day, and a booking that is waiting on the admin is flagged to the admin once instead of cancelled), cancels the paid bookings whose car's road tax or insurance had run out before the pickup date once the pickup time has come, finishes cancellations whose refunds stopped half way, gives a release time to online deposits nobody is returning, returns online deposits that are due back, records the earning of any returned community booking that does not have one yet (one it cannot record leaves an audit entry `host_earning.catch_up_failed`, at most one a day), queues the road tax and insurance expiry emails for hosts and the admin, retries queued emails and, once an hour, applies document retention. Runs are idempotent and safe across restarts and deployments.

**DNS (Cloudflare):** `A bangicarrental.my -> <server IP>` and `CNAME www -> bangicarrental.my`, both proxied, SSL mode Full (strict).

**Before deploying the marketplace release (the 20261203 migrations)**

1. Run these read-only queries in the Supabase SQL editor and keep the results:
   ```sql
   select v.id, v.label, v.registration_no, v.active, m.slug, m.status, m.daily_rate_sen from vehicles v join vehicle_models m on m.id = v.model_id;
   select reference, starts_at from bookings where source='manual' and status='confirmed' and payment_status='unpaid' and rental_status='not_started';
   select policyname, tablename from pg_policies where tablename in ('drivers','documents','verification_decisions');
   select conname from pg_constraint where conname like '%booking_id_fkey';
   select id, company_name, display_name from app_settings;
   ```
   - The cars: only a car that is `active` under a `bookable` type becomes `listed` (with the type's price); all others become `paused`. Every car that will be listed needs a registration number, or the launch checklist reopens and live checkout closes until it is entered in Admin > Listings.
   - Hand-made bookings that are confirmed but unpaid: after the deploy, open each in Admin > Bookings and use **Record cash payment** when the money is received, otherwise it cannot be handed over. This is the only place cash can still be recorded, and only for bookings added by hand.
   - The policies must include `own drivers`, `own documents` and `own verification decisions`, and the constraints `drivers_booking_id_fkey`, `documents_booking_id_fkey` and `verification_decisions_booking_id_fkey`: the migrations replace them by these names, and stop if one is missing.
   - The company and display names become the business host's legal and display names (the legal name is the party in the agreement). Correct them in Admin > Settings first if needed.
2. Switch live payments off (Admin > Settings > "Disable live payments") and wait until no checkout is in progress: `select count(*) from bookings where status = 'pending_payment';` returns 0 (holds expire after the checkout hold length). A payment that lands while the database and the image disagree can fail to confirm.
3. Take a database backup (Supabase > Database > Backups).
4. **Document retention:** the first hourly retention run after the deploy permanently deletes the identity documents of every driver whose licence has already expired, and of drivers whose last rental and newest upload are older than the retention period. To review them first, set the retention period to 0 (Admin > Settings) before deploying and set it back afterwards.

**Deploying a change, in this order**

1. Apply new database migrations (`pnpm db:push`). Normally migrations stay backward compatible with the image that is running, so this comes first. **The 20261203 marketplace migrations are the exception** (see Supabase above): deploy the new image immediately after. **So are the 20261204 money migrations:** the old image charges new bookings the wrong amount against them, so follow [Deploying the money release](#deploying-the-money-release-stage-2a-in-this-order).
2. Push to `main` and deploy in Coolify.
3. Post-deployment checks:
   - `https://bangicarrental.my/api/health` returns 200, and `/api/health?deep=1` returns `"database":"ok"`.
   - The homepage loads in BM and switches to English.
   - `/sign-in` sends a code to your email and lands on `/admin`.
   - Admin > Today shows no failed emails; the scheduled task's last run succeeded.
   - Billplz > Bills (or Stripe > Webhooks) shows the callbacks arriving.
   - `/host/apply` opens for a signed-in user, and `/` shows the business's car as bookable.
   - After the marketplace release, both of these return no rows (every booking's driver is linked to it, and every driver of a booking with an account belongs to that account):
     ```sql
     select d.id, d.booking_id from drivers d left join booking_drivers bd on bd.driver_id = d.id where bd.driver_id is null and d.booking_id is not null;
     select d.id from drivers d join booking_drivers bd on bd.driver_id = d.id join bookings b on b.id = bd.booking_id where d.owner_id is null and b.renter_id is not null;
     ```
   - Admin > Listings shows the business's cars with the expected status, and Admin > Today's launch checklist is complete. Then switch live payments back on.

**Erasing a user** (for example on request): delete their bookings first, then the user. A booking keeps its handover notes (`handover_notes`), so delete those notes before the booking. Once `supabase/manual/host_money_restrict.sql` has run, a booking or host with host ledger entries or payouts cannot be deleted at all: keep those records. A booking keeps its drivers linked (`booking_drivers` refuses to lose a driver), so deleting the user first fails while any of their drivers is on a booking. A host also needs their host papers, cars and host record removed before the account (see `scripts/cleanup-test-data.mjs` for the order). Remove their files in Storage too: `renter-documents/{user id}/`, and for a host `host-documents/{host id}/` and `listing-photos/{car id}/`.

**Rollback:** in Coolify open the application > Deployments (or Rollback) and redeploy the previous image. For releases whose migrations are additive the previous image keeps working against the newer schema, and the database should not be rolled back unless a migration itself is the fault. **That does not hold across the 20261203 migrations:** an image from before the marketplace no longer works against them. If the marketplace release has to be undone, fix forward with a new migration or restore the backup taken before `pnpm db:push`.

## Launch settings

Admin > Today shows a checklist until every item is done. Live payments cannot be enabled before then.

- Company name and contact phone (Settings)
- Pickup instructions in BM and English on each of the business's listed cars (Listings): shown to a renter only once they are ready for pickup
- Cancellation terms in BM and English (Settings): shown before payment and copied into the agreement
- Registration number for every listed car of the business (Listings): used in the private agreement, never shown publicly
- Agreement reviewed and published in BM and English (Agreement). The seeded text is a starter draft, not legal advice.
- Sender email and Resend key; payment provider keys (Billplz, or Stripe with its webhook secret)
- Before the first real customer: `pnpm cleanup:test-data --remote --all --confirm=WIPE-ALL-BOOKINGS`, swap the payment keys to the live values, then switch on "Enable live payments".

**Before opening community bookings** (a separate short list on Admin > Today, and checked when you switch on `community_bookings_enabled`; these never hold back the business's own bookings or live payments):

- Price limits (lowest and highest daily price) for every car type that is shown, Preview or Bookable (Fleet)
- Host terms in BM and English (Settings)
- An agreement published in BM and English that names the host (`{{host_name}}`) and the total paid (`{{total_paid}}`) (Agreement)
- The service fee and the host commission confirmed: Settings > Community hosting, check the two percentages and save the host settings once, even if nothing changes
- Valid cancellation rules (Settings > Community hosting)

How to work through them is under [Opening community bookings](#membuka-tempahan-komuniti--opening-community-bookings).

Other settings: operating hours, minimum notice (lead time), verification deadline, checkout hold length, maximum rental length, document retention period, email identity, the Bangi postcode list, the maximum car age.

### The owner's to-do list after deploying the marketplace release

1. **Host terms** (needed before community bookings can be switched on, not for the business's own bookings). Admin > Settings: write the host terms in BM and English (raise the version number whenever they change).
2. **Price limits** (same: needed before community bookings can be switched on). Admin > Fleet: for each car type set the lowest and highest daily price (and the highest deposit) a host may use.
3. **The business's Serena.** Admin > Listings > the Serena: enter the road tax and insurance expiry dates and upload both papers, and check the registration number and pickup instructions. Until the dates are entered no expiry reminder is sent for it.
4. **Agreement.** Admin > Agreement: the migration added a new **draft** in each language (the highest version number). It names the host (`{{host_name}}`) as the Owner, says the platform (`{{platform_name}}`) is only the service the booking was made through, and rewords the documents clause to "used to manage your rentals on this platform", with documents reused for later rentals until deleted under the retention rule. Review it (ideally with a lawyer) and publish it in **both** languages. Until you do, renters keep signing the published older text, which still names the company. Publishing does not change agreements already signed.
5. Keep `community_bookings_enabled` **off** until the checklist under [Opening community bookings](#membuka-tempahan-komuniti--opening-community-bookings) is complete and you have confirmed the permit and insurance position. The switch refuses to turn on until every item is done; the business's own bookings keep working in the meantime.
6. **Google Maps key** (needed only for address delivery; KLIA works without it). Create the key and set `GOOGLE_MAPS_API_KEY` in Coolify as in [Google Maps](#google-maps-address-delivery), or leave it unset and address delivery stays off.
7. **Handover places.** Admin > Settings > Handover places: write the KLIA T1 and T2 meeting points in BM and English (a host cannot turn KLIA on while any of the four is empty) and check the caps (KLIA RM80 each way, delivery RM30 base + RM2/km up to 50 km to start). Then Admin > Agreement: the places release added a new **draft** in each language with a clause "3A. Pickup and return" naming `{{pickup_place}}`, `{{return_place}}` and `{{delivery_fees}}`. Review it (ideally with a lawyer), also change the clause 4 line "Total paid online (rental, service fee and security deposit)" / "Jumlah dibayar dalam talian (sewa, yuran perkhidmatan dan deposit keselamatan)" so it mentions the delivery fees, and publish it in **both** languages. KLIA and address delivery are offered to renters only while the published agreement in both languages has all three placeholders; Handover places warns you of any that is missing.

### Deploying the money release (stage 2A), in this order

From this release every new booking pays the service fee and the deposit online. Between the money migrations and the new image, the old image would take bookings it charges the wrong amount (the payment then needs attention), so no booking may be made in that window.

1. **Pause the business listing.** Admin > Listings > the business's car: pause it, so no new hold can start. Wait until `select count(*) from bookings where status = 'pending_payment';` returns 0 (holds already open are safe in both images). Take a database backup (Supabase > Database > Backups).
2. **Apply the migrations** `20261204000100` to `20261204000700`, in order, through the Supabase connector, and verify them as for stage 1 (`supabase migration list`, then mark them applied with `supabase migration repair --status applied`). Spot check: `select proname from pg_proc where proname in ('cancel_manual_refund', 'schedule_cancelled_deposit_release', 'schedule_missed_deposit_releases', 'record_host_payout');` returns four rows.
3. **Deploy the new image** and confirm it is healthy (`/api/health?deep=1`), and that the scheduled task's response (Coolify > Scheduled Tasks > `tick` > last run) includes `deposit_catch_up`, `deposits` and `earnings`.
4. **Check for bookings the old image made on the new schema:** `select reference, status, payment_status from bookings where deposit_online and created_at < '<time the new image went live>' and created_at > '<time the migrations started>';`. Anything listed needs the admin (refund it or re-book it).
5. **Publish the two agreement drafts** (Admin > Agreement: the newest draft in each language, which uses `{{service_fee}}` and `{{total_paid}}`), straight after the new image is healthy and never before: the old image does not know those placeholders and would print them literally. If the owner had edited the published template, merge those edits into the drafts first (the drafts are built from the stage 1 starter text, not from the published text). Publishing regenerates every agreement still waiting for a signature on a booking with its deposit paid online; a signed agreement is never changed, and a booking made before the fees keeps the newest text that does not say the deposit was paid online.
6. **Re-list the car** and check the three settings in Admin > Settings > Community hosting: the service fee (5%), the host commission (10%) and the deposit waiting time (48 hours).
7. **If the new image fails,** keep the listing paused and fix forward: the old image must not take bookings on the new schema.

Keep `community_bookings_enabled` **off** until the checklist is complete and the owner has confirmed the permit and insurance position (see [Opening community bookings](#membuka-tempahan-komuniti--opening-community-bookings)).

### Deploying the booking-rules release (stage 2B), in this order

This release brings the cancellation rules, the paperwork deadline the scheduled task enforces, request-first booking, date changes the host decides, and the opening checklist. Community bookings stay off; the business's own bookings go on throughout, so follow the steps in order.

1. **Before anything, look at what is open on production.** In the Supabase SQL editor, list the confirmed bookings not yet picked up and the cancellation or date-change requests still waiting, and decide every waiting request in Admin > Bookings before the release (a renter cannot send a cancellation request after it):

   ```sql
   select reference, starts_at, source, payment_status, paid_at from bookings where status='confirmed' and rental_status='not_started' order by starts_at;
   select count(*) from booking_requests where status='pending';
   ```

   Then check that every listed car's road tax and insurance dates are current, because from this release a booking is cancelled at pickup time when the car's recorded paper has run out:

   ```sql
   select registration_no, road_tax_expiry, insurance_expiry from vehicles where listing_status='listed';
   ```

   Correct any date that is out of date in Admin > Listings > the car.
2. **Make the cancellation terms agree with the business car's rule.** Read the cancellation terms in Admin > Settings (BM and English) against the rule of the business's car, Moderate by default: a full refund 72 hours or more before pickup, half the rental after that (the service fee comes back only with a full refund; the deposit always comes back). New bookings show both the terms and the rule before payment, and the agreement prints the terms, so they must say the same thing. Change the terms, or the car's rule in step 7, until they do.
3. **Apply the nine migrations, in order,** through the Supabase connector, and verify them as for stage 2A (`supabase migration list`, then mark them applied with `supabase migration repair --status applied`):
   1. `20261205000100_cancellation_presets`
   2. `20261205000200_cancellation_earning`
   3. `20261205000300_requests`
   4. `20261205000310_request_windows`
   5. `20261205000330_host_date_change_requests`
   6. `20261205000400_handover_notes`
   7. `20261205000410_missed_earnings_one_by_one`
   8. `20261205000420_payable_host_entries`
   9. `20261205000500_fees_confirmed`
4. **Deploy the new image straight after** and confirm it is healthy (`/api/health?deep=1`). Until it is live, the old image keeps writing handover notes to the old columns that `20261205000400` emptied, so check them once the new image is live:

   ```sql
   select count(*) from bookings where handover_refused_note is not null;
   select count(*) from handovers where problem_note is not null and problem_note <> '';
   ```

   Both must be 0. If either is not, run the copy-and-blank statements at the end of `20261205000400_handover_notes.sql` again (the two `insert into public.handover_notes` statements and the two `update` statements after them), in the SQL editor: they copy only what is still in the old columns.
5. **Check the scheduled task.** Its response (Coolify > Scheduled Tasks > `tick` > last run) must include the steps `requests`, `verification`, `expired_papers` and `cancellations`, and none of them may be `{"error":true}`.
6. **Run `supabase/manual/host_money_restrict.sql`** in the SQL editor, with the foreign key check from [Supabase](#supabase) before and after: `select conname, confdeltype from pg_constraint where conrelid in ('host_ledger'::regclass,'host_payouts'::regclass) and contype='f'`. The query lists six foreign keys. The script changes three of them, `host_payouts_host_id_fkey`, `host_ledger_host_id_fkey` and `host_ledger_booking_id_fkey`: before, they show `c` (cascade); afterwards they must show `r` (restrict). The other three (on `paid_by`, `payout_id` and `created_by`) are left as they are and must read the same before and after.
7. **Set each business car's cancellation rule and booking mode** in Admin > Listings > the car: the rule (Flexible, Moderate or Strict, as agreed in step 2) and whether it books at once or on request. New bookings take the rule the car has when they are made.

**What changes for the business's own bookings:**

- The paperwork deadline (`verification_deadline_hours` before pickup) is now enforced: a booking made from this release on whose renter has not finished driver details, a correction or the signature by then is cancelled automatically, under the car's rule. The renter always gets at least 3 hours from the moment a step becomes theirs (the payment, a move of the dates, an agreement to sign or the last driver's approval, a correction asked for, or a document or driver they changed), and is never cancelled less than 3 hours after a reminder of the deadline: if none was sent in time, one is sent and the booking is cancelled 3 hours later at the earliest.
- A booking made from this release on is cancelled with a full refund at pickup time if the car's recorded road tax or insurance ran out before the pickup date, so keep those dates current in Admin > Listings.
- An admin's cancellation now always settles a refund under the choice made: the car's rule or a full refund.
- A booking made before this release is never cancelled automatically (not for the deadline, not for the car's papers) and has no in-app cancel for the renter: the renter contacts the business, and the admin cancels it from the booking's page (under the Moderate rule unless a full refund is chosen).
- A booking stuck pending payment (a payment that needs attention, a payment stuck processing, a checkout that cannot be closed) is freed with **Release hold** on its admin page. It moves no money: refund anything received in the Payment section.
- A car can be set to request-first whether or not community bookings are open.

### Deploying the places release (stage 3), in this order

This release lets a car be picked up and returned at KLIA (T1 or T2) or at the renter's address for a fee, records every driver's nationality and licence country and asks for an international driving permit for a licence from outside ASEAN, and lets the renter choose FPX or card. The old image keeps booking between the migrations and the new image (its bookings are at the host both ways, with no fees, and the new pages show them so), so the business's own bookings go on throughout.

1. **Apply the five migrations, in order,** through the Supabase connector, and verify them as for stage 2A (`supabase migration list`, then mark them applied with `supabase migration repair --status applied`):
   1. `20261206000100_handover_places`
   2. `20261206000200_trip_booking`
   3. `20261206000300_delivery_refunds`
   4. `20261206000400_agreement_place_drafts`
   5. `20261206000500_foreign_drivers`

   Spot check: `select proname from pg_proc where proname in ('trip_fees', 'quote_trip', 'book_vehicle');` returns three rows, and `select count(*) from agreement_templates where status = 'draft' and body like '%{{pickup_place}}%';` returns 2.
2. **Deploy the new image straight after** and confirm it is healthy (`/api/health?deep=1`) and that a car page and the book page show a price. Every price the new image shows and every booking it makes goes through `quote_trip` and `book_vehicle`, which only the migrations add, so the image must never go out before them.
3. **Google Maps.** Set `GOOGLE_MAPS_API_KEY` in Coolify with Places API (New), Geocoding API and Routes API enabled, the key restricted to those three APIs and to the server's IP address (see [Google Maps](#google-maps-address-delivery)), and redeploy. Or leave it unset: address delivery then stays off and KLIA still works.
4. **Fill the KLIA instructions** in Admin > Settings > Handover places: the meeting point at T1 and at T2, in BM and English. A host cannot turn KLIA on while any of the four is empty.
5. **Review and publish the new agreement drafts** (Admin > Agreement, the newest draft in each language) before any car turns KLIA or delivery on, and never before the new image is live (the old image does not know the new placeholders and would print them literally). Also change the copied clause 4 line "Total paid online (rental, service fee and security deposit)" (BM: "Jumlah dibayar dalam talian (sewa, yuran perkhidmatan dan deposit keselamatan)") so it mentions the delivery fees. If the owner had edited the published text, check the edits are in the drafts (each draft is copied from the newest published or draft text of its language). Until both languages are published, KLIA and address delivery are not offered to renters, whatever the cars say.
6. **Check the scheduled task** as before: its response (Coolify > Scheduled Tasks > `tick` > last run) has no step with `{"error":true}`.

**What changes for the business's own bookings:**

- Nothing about where the car is handed over until a car turns KLIA or delivery on (Admin > Listings > the car, or the host's car form): every car starts with both off, and a booking is at the host both ways and free.
- The renter picks FPX (Billplz) or card (Stripe) at checkout once Stripe is configured in the same mode (test or live) as Billplz. With only Billplz there is no choice and nothing changes.
- Every new or edited driver gives a nationality and a licence country. Existing MyKad drivers were set to Malaysian with a Malaysian licence; existing passport drivers have neither and are asked on their next edit (an approved one stays approved until then). A passport driver waiting for review without them cannot be approved: the admin requests a correction so the renter adds them.
- A licence from a country outside ASEAN needs an international driving permit uploaded with it (ASEAN here is Brunei, Cambodia, Indonesia, Laos, Malaysia, Myanmar, the Philippines, Singapore, Thailand and Vietnam; Timor-Leste is not yet counted, until the owner has confirmed with JPJ, so a Timor-Leste licence needs a permit for now). The rule follows the licence country, not the nationality. The admin cannot approve such a driver without the permit, unless the permit is waived with a reason on the driver's review page.

## Membuka tempahan komuniti / Opening community bookings

*Ringkasan:* tempahan untuk kereta hos komuniti dibuka dengan satu suis (`community_bookings_enabled`, Tetapan > Hos komuniti). Suis itu enggan dihidupkan selagi ada satu item senarai semak di Admin > Hari ini yang belum selesai, dan tempahan syarikat sendiri tidak pernah terhenti kerananya. Sebelum menghidupkannya, pemilik perlu mengesahkan kedudukan permit sewa-dan-pandu dan insurans. Bayaran balik Billplz dan bayaran kepada hos dibuat sendiri melalui pindahan bank.

*Summary:* community bookings are opened with one switch (`community_bookings_enabled`, Settings > Community hosting). The switch refuses to turn on while a checklist item on Admin > Today is open, and the business's own bookings are never held back by the list. Before switching it on, the owner must confirm the hire-and-drive permit and insurance position. Billplz refunds and host payouts are paid by hand.

**1. The checklist** (Admin > Today > "Before opening community bookings", also shown in Admin > Settings; the switch is checked on the server when the settings are saved, not only in the page):

| Item | Done when | Fix it in |
|---|---|---|
| Price limits | every car type that is shown has a lowest and a highest daily price | Admin > Fleet |
| Host terms | written in BM and English | Admin > Settings > Community hosting |
| Host agreement | a published agreement in BM **and** English that contains both `{{host_name}}` and `{{total_paid}}` (the newest drafts of `20261203000800` and `20261204000600` do; the older published starter text does not) | Admin > Agreement |
| Fees confirmed | an admin has saved the host settings form at least once, even with the values unchanged (it sets `app_settings.fees_confirmed`, which nothing else sets, and the audit entry `settings.updated` records it with the two percentages). Check the renter service fee (default 5%), the host commission (default 10%) and the deposit wait (default 48 hours) first. The save that switches community bookings on counts | Admin > Settings > Community hosting |
| Cancellation rules | the three presets pass validation (the form refuses a refund that grows as pickup gets nearer, a half-filled tier, or a number out of range) | Admin > Settings > Community hosting |

**2. The owner's decision, which the list cannot check:** confirm how the hire-and-drive permit (APAD) and insurance apply to a peer-to-peer platform before inviting hosts, as listed in the spec's open questions (`docs/superpowers/specs/2026-12-03-community-marketplace-design.md`). Private car insurance usually excludes paid rental.

**3. What each cancellation preset means.** Each car has one of three rules; the numbers are in Admin > Settings > Community hosting, and every booking keeps the rule it was quoted under, so a later change affects only later bookings. The defaults:

| Preset | Refund of the rental | Notes |
|---|---|---|
| Flexible (Fleksibel) | 100% at least 24 hours before pickup, 0% after | |
| Moderate (Sederhana) | 100% at least 72 hours before pickup, 50% after | the default for a new car |
| Strict (Tegas) | 100% at least 7 days before pickup, 50% at least 72 hours before, 0% after | |

The deposit is always returned. The service fee is returned only with a full refund. A host who cancels a confirmed booking gives the renter a full refund and pays a penalty (`host_cancel_penalty_sen`, default RM50), and a host with `host_cancel_flag_count` cancellations (default 3) within `host_cancel_flag_days` (default 90) is flagged to the admin. A renter who has not come can be marked a no-show by the host once `no_show_wait_minutes` (default 120) have passed after the pickup time; the renter is then refunded the preset's percentage for a cancellation after its last tier, and the host earns the rest. A car whose road tax or insurance has expired cannot be handed over; the booking is cancelled with a full refund and the host answers for it.

**4. Refunds and payouts are paid by hand.**

- A refund of a Billplz payment is a queue: it waits in Admin > Refunds, the admin pays it by bank transfer (the renter adds bank details at `/account/bank`) and marks it done with the transfer's reference. A refund of a Stripe payment goes back to the card by itself.
- A host's earning (the rental less the commission) is recorded when the return is confirmed. Hosts are paid by hand: Admin > Payouts lists each host who is owed money with their bank details, the admin makes the transfer and records it there with its reference, which marks what it paid.
- A rental refund on a returned community booking can be deducted from the host's earning (the box "Deduct from the host's earning" on the refund form, ticked unless the admin unticks it; if the earning was already paid out, the amount comes off the next payout). The deduction is given back if the refund is cancelled or fails.
- A host earning that the scheduled task's catch-up cannot record leaves the audit entry `host_earning.catch_up_failed` (one a day per booking) and is tried again after the other bookings; check Admin > Audit for it.

**5. What the cron enforces by itself** (`/api/cron/tick`, every minute, in this order; each step is idempotent and one failing step does not stop the others):

1. **Unanswered requests lapse.** A request-first booking the host has not answered within `host_response_hours` (default 12; never later than the minimum notice before pickup) is marked lapsed, its dates are freed, and the renter and the host are emailed.
2. **Unpaid holds expire.** A checkout hold past its time is closed and re-checked with the provider, then released; an accepted request the renter did not pay within `payment_window_hours` (default 12, with the same limit) is released the same way.
3. **Verification deadline.** A booking paid online whose renter still owes driver details, a correction or a signature when the deadline comes (`verification_deadline_hours` before pickup, but at least 3 hours after the payment, after the dates were moved, or after the step became the renter's: an agreement to sign, a correction asked for, a document or driver they changed) is cancelled as a late cancellation by the renter, under the car's rule. The renter is reminded once for each deadline, in its last 24 hours, and is never cancelled less than 3 hours after that reminder; past a deadline without one, a reminder giving 3 hours is sent first. A booking that is waiting on the admin (a review, a missing agreement, a payment problem) is never cancelled: the admin is emailed once instead. Only bookings made under the cancellation rules (from the stage 2B release on) whose pickup is still to come are looked at.
4. **Expired papers.** A confirmed booking not yet picked up whose car's road tax or insurance ran out before the pickup date is cancelled once the pickup time has come, with a full refund; the host answers for it. Only bookings made under the cancellation rules are looked at.
5. **Half-finished cancellations are finished.** The refunds a cancellation queued, each step once.
6. **Forgotten deposits get a release time**, and **deposits that are due are returned** (a deposit held for a problem is left alone).
7. **Missed host earnings are recorded** for returned community bookings (see the catch-up note above).
8. Expiry reminders to hosts and the admin, listings with expired papers flagged, queued emails sent, and once an hour document retention.

What the cron does **not** do, so the admin or the host does it: it never marks a no-show, never settles a handover the host refused (the admin chooses the no-show rule or a full refund), never pays a refund or a payout, and never answers a host's date-change request.

**6. Before switching on, in order:** run the stage 2B migrations and `supabase/manual/host_money_restrict.sql` (see [Supabase](#supabase)), complete the checklist, confirm the permit and insurance position, then tick "Allow bookings on community cars" in Admin > Settings > Community hosting and save.

## Adding another car type or car

No code change is needed. Admin > Fleet adds a car type (name, seats, price limits, image) and sets it to Preview or Bookable. **Preview and Bookable now differ only in how a type with no listed car is shown** ("Planned addition" or "Bookings opening soon"): a listed car of either type is shown and can be booked. Only Hidden keeps a type's cars off the site. Cars are added in Admin > Listings ("Car for the business") or by a host at `/host/cars/new`; each car sets its own price and deposit inside the limits of its type.
