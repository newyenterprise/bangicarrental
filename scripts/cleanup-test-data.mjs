// Removes fictional test data before launch.
//
//   pnpm cleanup:test-data                 dry run: shows what would be removed
//   pnpm cleanup:test-data --confirm       removes records for *@example.test only
//   pnpm cleanup:test-data --all --confirm=WIPE-ALL-BOOKINGS
//                                          also removes EVERY booking, payment record,
//                                          email and audit entry (use once, before the
//                                          first real customer; never after)
//
// The settings come from the file named by ENV_FILE (default .env.local). The script runs
// only against a local Supabase stack (ENV_FILE=.env.rehearsal); to run it against any other
// project, such as production, add --remote to every command above.
//
// For test accounts (*@example.test) it removes, in this order: the photos and papers
// of their cars and their own host papers (files and rows), their bookings and every
// other booking made with a test email (with their handover notes), the admin blocks on their cars, their cars,
// their host records, the identity documents stored under their account, the car
// types made by the end-to-end tests (slug starting "e2e-"), their drivers (with the
// drivers' document rows and review decisions), and the accounts. Bookings go before
// cars because a car cannot be deleted while a booking uses it; drivers go before the
// accounts because a driver remembers the (test) admin who reviewed it and the account
// that uploaded its papers, and those references would stop the account's deletion. Money records are counted in
// the summary: a test booking's refunds go with the booking (before the admin account that completed them); the
// host ledger entries of test bookings and test hosts, and the test hosts' payouts, are removed before the bookings,
// entries first because an entry points at its payout (once supabase/manual/host_money_restrict.sql has run, a
// booking or host with ledger rows can no longer be removed before them); and an account's bank details for refunds
// go with the account. With --all the host ledger and every payout are emptied the same way first, since they only
// ever describe the bookings that are removed.
// Emails still queued for a test address go too. The audit log is kept (it names no
// one once the accounts are gone) unless --all is given.
//
// The business's cars and every real host's cars, settings, agreement templates and
// real accounts are never touched. Nothing is deleted without --confirm. Every step
// is checked: on the first failure it stops, prints what was removed so far and exits
// with a non-zero code.
import { config } from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { removeCarBlocks } from './cleanup-blocks.mjs';
import { isLocalSupabaseUrl } from './local-guard.mjs';

config({ path: process.env.ENV_FILE || '.env.local', quiet: true });
config({ quiet: true });

const args = process.argv.slice(2);
const all = args.includes('--all');
const remote = args.includes('--remote');
const confirmArg = args.find((a) => a.startsWith('--confirm'));
const confirmed = all ? confirmArg === '--confirm=WIPE-ALL-BOOKINGS' : confirmArg === '--confirm';
const TEST_DOMAIN = '@example.test';
// The end-to-end specs name the car types they create e2e-<run>-<tag>.
const E2E_SLUG_PREFIX = 'e2e-';
const BUCKET = {
  renterDocuments: 'renter-documents',
  agreements: 'agreements',
  handoverPhotos: 'handover-photos',
  modelImages: 'model-images',
  hostDocuments: 'host-documents',
  listingPhotos: 'listing-photos',
};

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (see .env.example).');
  process.exit(1);
}
if (!remote && !isLocalSupabaseUrl(url)) {
  console.error(`Refusing to run: ${new URL(url).host} is not a local Supabase stack.`);
  console.error('Use ENV_FILE=.env.rehearsal for the local stack, or add --remote to run against the project in the settings file.');
  process.exit(1);
}
const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
console.log(`Project: ${new URL(url).host}`);

const removed = {
  'listing photo files': 0,
  'listing photo rows': 0,
  'host document files': 0,
  'host document rows': 0,
  'booking files': 0,
  'handover notes': 0,
  bookings: 0,
  'refunds (with their bookings)': 0,
  'host earnings entries': 0,
  'host payouts': 0,
  'car blocks': 0,
  cars: 0,
  'host records': 0,
  'identity document files': 0,
  'bank details for refunds (with the accounts)': 0,
  'car types': 0,
  'car type images': 0,
  drivers: 0,
  'emails to test addresses': 0,
  'test accounts': 0,
};

function printRemoved() {
  for (const [what, count] of Object.entries(removed)) console.log(`  ${what}: ${count}`);
}

function stop(step, error) {
  console.error(`\nStopped: could not ${step}: ${error?.message ?? error}`);
  console.error('Removed before stopping:');
  printRemoved();
  console.error('Nothing after this step was removed. Fix the cause and run the script again.');
  process.exit(1);
}

/** Runs a query and stops the script if it failed. */
async function must(query, step) {
  const { data, error } = await query;
  if (error) stop(step, error);
  return data ?? [];
}

const chunks = (list, size = 100) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

/** Rows whose column is one of the ids, read in chunks. */
async function selectIn(table, columns, column, ids, step) {
  const rows = [];
  for (const chunk of chunks(ids)) rows.push(...(await must(db.from(table).select(columns).in(column, chunk), step)));
  return rows;
}

/** Deletes rows whose column is one of the ids, in chunks, and returns how many were deleted. */
async function deleteIn(table, column, ids, step) {
  let count = 0;
  for (const chunk of chunks(ids)) count += (await must(db.from(table).delete().in(column, chunk).select('id'), step)).length;
  return count;
}

/** Every file path under a folder of a bucket. */
async function listFiles(bucket, prefix) {
  const paths = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await db.storage.from(bucket).list(prefix, { limit: 1000, offset });
    if (error) stop(`list ${bucket}/${prefix}`, error);
    for (const entry of data ?? []) {
      const path = `${prefix}/${entry.name}`;
      if (entry.id === null) paths.push(...(await listFiles(bucket, path)));
      else paths.push(path);
    }
    if (!data || data.length < 1000) return paths;
  }
}

/** Removes the given files from a bucket and returns how many were removed. */
async function removeFiles(bucket, paths, step) {
  let count = 0;
  for (const chunk of chunks(paths)) {
    const { data, error } = await db.storage.from(bucket).remove(chunk);
    if (error) stop(step, error);
    count += data?.length ?? 0;
  }
  return count;
}

async function emptyFolder(bucket, prefix, step) {
  return removeFiles(bucket, await listFiles(bucket, prefix), step);
}

// ---------------------------------------------------------------------------
// What would be removed
// ---------------------------------------------------------------------------
const users = [];
for (let page = 1; ; page += 1) {
  const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 });
  if (error) stop('list accounts', error);
  users.push(...data.users);
  if (data.users.length < 1000) break;
}
const testUsers = users.filter((u) => u.email?.toLowerCase().endsWith(TEST_DOMAIN));
const testUserIds = testUsers.map((u) => u.id);

const testHosts = await selectIn('hosts', 'id', 'user_id', testUserIds, 'read the test hosts');
const testHostIds = testHosts.map((h) => h.id);
const testCars = await selectIn('vehicles', 'id', 'host_id', testHostIds, 'read the test hosts’ cars');
const testCarIds = testCars.map((v) => v.id);
const photos = await selectIn('vehicle_photos', 'id, storage_path', 'vehicle_id', testCarIds, 'read the listing photos');
// A host's own papers (MyKad, proof of address) and their cars' papers all carry the host id.
const hostDocuments = await selectIn('host_documents', 'id, storage_path', 'host_id', testHostIds, 'read the host documents');

let bookingQuery = db.from('bookings').select('id, reference, customer_email, status');
if (!all) bookingQuery = bookingQuery.like('customer_email', `%${TEST_DOMAIN}`);
const bookings = await must(bookingQuery, 'read bookings');
// Money records that go with them: refunds with their bookings, ledger entries with their bookings or hosts, payouts and
// bank details with their hosts and accounts. With --all the whole ledger and every payout are cleared.
const bookingIds = bookings.map((b) => b.id);
const refundRows = await selectIn('refunds', 'id', 'booking_id', bookingIds, 'read the refunds');
const ledgerIds = new Set();
const payoutIds = new Set();
if (all) {
  for (const row of await must(db.from('host_ledger').select('id'), 'read the host ledger')) ledgerIds.add(row.id);
  for (const row of await must(db.from('host_payouts').select('id'), 'read the host payouts')) payoutIds.add(row.id);
} else {
  for (const row of await selectIn('host_ledger', 'id', 'booking_id', bookingIds, 'read the host ledger')) ledgerIds.add(row.id);
  for (const row of await selectIn('host_ledger', 'id', 'host_id', testHostIds, 'read the host ledger')) ledgerIds.add(row.id);
  for (const row of await selectIn('host_payouts', 'id', 'host_id', testHostIds, 'read the host payouts')) payoutIds.add(row.id);
}
const bankDetails = await selectIn('renter_bank_details', 'user_id', 'user_id', testUserIds, 'read the bank details for refunds');
const carTypes = await must(db.from('vehicle_models').select('id, slug').like('slug', `${E2E_SLUG_PREFIX}%`), 'read the test car types');

console.log(`${all ? 'ALL bookings' : `Bookings for *${TEST_DOMAIN}`}: ${bookings.length}`);
console.log(`Test accounts (*${TEST_DOMAIN}): ${testUsers.length}`);
console.log(`  their host records: ${testHosts.length}, cars: ${testCars.length}, listing photos: ${photos.length}, host documents: ${hostDocuments.length}`);
console.log(`  refunds: ${refundRows.length}, host earnings entries: ${ledgerIds.size}, host payouts: ${payoutIds.size}, bank details for refunds: ${bankDetails.length}`);
console.log(`Test car types (${E2E_SLUG_PREFIX}*): ${carTypes.length}`);

if (!confirmed) {
  console.log('\nDry run only. Nothing was deleted.');
  console.log(all ? 'To proceed: --all --confirm=WIPE-ALL-BOOKINGS' : 'To proceed: --confirm');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Removal, in an order the foreign keys allow
// ---------------------------------------------------------------------------

// 1. Listing photos of the test hosts' cars: files, then rows (and anything left in each car's folder).
removed['listing photo files'] += await removeFiles(BUCKET.listingPhotos, photos.map((p) => p.storage_path), 'remove listing photo files');
for (const carId of testCarIds) removed['listing photo files'] += await emptyFolder(BUCKET.listingPhotos, carId, 'remove listing photo files');
removed['listing photo rows'] = await deleteIn('vehicle_photos', 'id', photos.map((p) => p.id), 'delete listing photo rows');

// 2. Host documents (the hosts' own and their cars'): files, then rows.
removed['host document files'] += await removeFiles(BUCKET.hostDocuments, hostDocuments.map((d) => d.storage_path), 'remove host document files');
for (const hostId of testHostIds) removed['host document files'] += await emptyFolder(BUCKET.hostDocuments, hostId, 'remove host document files');
removed['host document rows'] = await deleteIn('host_documents', 'id', hostDocuments.map((d) => d.id), 'delete host document rows');

// 3. Bookings: their files, their handover notes (which keep their booking), then the rows (payments, refunds, host
//    earnings, occupancy, handovers, agreements... cascade).
for (const booking of bookings) {
  for (const bucket of [BUCKET.renterDocuments, BUCKET.agreements, BUCKET.handoverPhotos]) {
    removed['booking files'] += await emptyFolder(bucket, booking.id, `remove the files of booking ${booking.reference}`);
  }
}
removed['handover notes'] = await deleteIn('handover_notes', 'booking_id', bookingIds, 'delete the handover notes');
// The ledger entries, then the payouts they point at: before the bookings and hosts they belong to.
removed['host earnings entries'] = await deleteIn('host_ledger', 'id', [...ledgerIds], 'delete the host ledger entries');
removed['host payouts'] = await deleteIn('host_payouts', 'id', [...payoutIds], 'delete the host payouts');
removed.bookings = await deleteIn('bookings', 'id', bookingIds, 'delete bookings');
removed['refunds (with their bookings)'] = refundRows.length;
if (all) {
  for (const [table, step] of [
    ['payment_events', 'delete payment events'],
    ['email_outbox', 'delete queued emails'],
    ['audit_log', 'delete the audit log'],
  ]) {
    await must(db.from(table).delete().not('id', 'is', null), step);
  }
  await must(db.from('occupancy').delete().eq('kind', 'hold'), 'delete checkout holds');
}

// 4. Admin blocks left on the test hosts' cars (kind 'block' only: a booking's row goes with its booking), then the
//    cars. A car that still has a booking made with a real email is refused by the database, and the script stops there.
try {
  removed['car blocks'] = await removeCarBlocks(db, testCarIds);
} catch (error) {
  stop('delete the blocks on the test hosts’ cars', error);
}
removed.cars = await deleteIn('vehicles', 'id', testCarIds, 'delete the test hosts’ cars');

// 5. Host records (their ledger entries and payouts were removed in step 3).
removed['host records'] = await deleteIn('hosts', 'id', testHostIds, 'delete the test host records');

// 6. Identity documents stored under each test account ({owner_id}/...). Their rows go with the account.
for (const userId of testUserIds) {
  removed['identity document files'] += await emptyFolder(BUCKET.renterDocuments, userId, 'remove identity document files');
}

// 7. Car types made by the end-to-end tests, with their images.
for (const type of carTypes) removed['car type images'] += await emptyFolder(BUCKET.modelImages, type.id, `remove the images of car type ${type.slug}`);
removed['car types'] = await deleteIn('vehicle_models', 'id', carTypes.map((t) => t.id), 'delete the test car types');

// 8. The test accounts' drivers (their document rows and review decisions cascade). Their files were
//    removed in step 6 and their bookings in step 3.
removed.drivers = await deleteIn('drivers', 'owner_id', testUserIds, 'delete the test accounts’ drivers');

// Emails queued for a test address without a booking (driver decisions, host decisions) are not removed with a booking.
removed['emails to test addresses'] = (
  await must(db.from('email_outbox').delete().like('to_email', `%${TEST_DOMAIN}`).select('id'), 'delete the emails queued for test addresses')
).length;

// 9. The accounts (their profiles cascade). A test admin who saved the settings is no longer named on them.
if (testUserIds.length) await must(db.from('app_settings').update({ updated_by: null }).in('updated_by', testUserIds), 'clear the settings’ last editor');
for (const user of testUsers) {
  const step = `delete test account ${user.id}`;
  const { error } = await db.auth.admin.deleteUser(user.id).catch((err) => ({ error: err }));
  if (error) stop(step, error);
  removed['test accounts'] += 1;
}
removed['bank details for refunds (with the accounts)'] = bankDetails.length;

console.log('Removed:');
printRemoved();
