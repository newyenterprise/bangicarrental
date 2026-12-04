import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { Quote } from '@/lib/types';
import { applyMigrations, asUser, createHost, createTestDb, createUser } from './harness';

let db: PGlite;
let serena: string;
let serenaUnit: string;
let hostA: string;
let listedCar: string;

// Asia/Kuala_Lumpur is UTC+8 all year.
const at = (day: number, hour = 10) => new Date(Date.UTC(2031, 0, day, hour - 8)).toISOString();

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

type HoldResult = { booking_id: string; reference: string; quote: Quote };

async function hold(vehicle: string, start: string, end: string, email = 'aina@example.test') {
  return (
    await one<{ r: HoldResult }>('select public.create_vehicle_hold($1,$2,$3,$4,$5,$6,$7,$8) as r', [
      vehicle, start, end, 'Aina Test', email, '0123456789', 'ms', null,
    ])
  ).r;
}

beforeAll(async () => {
  db = await createTestDb();
  serena = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
  serenaUnit = (await one<{ id: string }>('select id from vehicles where model_id = $1', [serena])).id;
  // A community host with no commission rate of its own and one listed car.
  const userA = await createUser(db, 'money-a@example.test');
  hostA = await createHost(db, userA);
  listedCar = (
    await one<{ id: string }>(
      `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
       values ($1, $2, 'A-LISTED', 'REG A-LISTED', 'listed', 12000, 20000) returning id`,
      [serena, hostA],
    )
  ).id;
  await db.query('update app_settings set community_bookings_enabled = true');
});

describe('fees in the quote', () => {
  it('starts with a 5% service fee, a 10% commission and a 48-hour deposit release', async () => {
    const s = await one<{ renter_fee_pct: number; host_commission_pct: number; deposit_release_hours: number }>(
      'select renter_fee_pct::float8 as renter_fee_pct, host_commission_pct::float8 as host_commission_pct, deposit_release_hours from app_settings',
    );
    expect(s).toEqual({ renter_fee_pct: 5, host_commission_pct: 10, deposit_release_hours: 48 });
  });

  it('refuses settings outside their limits', async () => {
    for (const sql of [
      'update app_settings set renter_fee_pct = 30.01',
      'update app_settings set renter_fee_pct = -1',
      'update app_settings set host_commission_pct = 50.01',
      'update app_settings set host_commission_pct = -1',
      'update app_settings set deposit_release_hours = 721',
      'update app_settings set deposit_release_hours = -1',
    ]) {
      await expect(db.query(sql)).rejects.toThrow(/check constraint/);
    }
  });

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
    try {
      const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(5)])).q;
      expect(q).toMatchObject({ commission_pct: 15, commission_sen: 3600, host_earnings_sen: 20400 });
    } finally {
      await db.query('update hosts set commission_pct = null where id = $1', [hostA]);
    }
  });

  it('rounds a fee to the nearest sen', async () => {
    await db.query('update vehicles set daily_rate_sen = 12345 where id = $1', [listedCar]); // 5% = 617.25
    try {
      const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(4)])).q;
      expect(q.service_fee_sen).toBe(617);
      // 10% = 1234.5, which rounds up
      expect(q).toMatchObject({ commission_sen: 1235, host_earnings_sen: 11110, total_sen: 12345 + 617 + 20000 });
    } finally {
      await db.query('update vehicles set daily_rate_sen = 12000 where id = $1', [listedCar]);
    }
  });

  it('stores the quoted amounts on the booking, and later changes to the settings do not touch it', async () => {
    const h = await hold(listedCar, at(8), at(10));
    await db.query('update app_settings set renter_fee_pct = 9, host_commission_pct = 20');
    try {
      const b = await one('select service_fee_sen, commission_sen, host_earnings_sen, total_sen, deposit_online from bookings where id = $1', [h.booking_id]);
      expect(b).toEqual({ service_fee_sen: 1200, commission_sen: 2400, host_earnings_sen: 21600, total_sen: 45200, deposit_online: true });
      const pcts = await one('select service_fee_pct::float8 as service_fee_pct, commission_pct::float8 as commission_pct, deposit_status from bookings where id = $1', [h.booking_id]);
      expect(pcts).toEqual({ service_fee_pct: 5, commission_pct: 10, deposit_status: 'due' });
      // The booking's copy of the quote carries the same amounts.
      expect(h.quote).toMatchObject({ service_fee_sen: 1200, total_sen: 45200, deposit_online: true });
    } finally {
      await db.query('update app_settings set renter_fee_pct = 5, host_commission_pct = 10');
      await db.query('select public.release_booking_hold($1)', [h.booking_id]);
    }
  });

  it('marks no deposit as due when the car asks for none', async () => {
    await db.query('update vehicles set deposit_sen = 0 where id = $1', [listedCar]);
    try {
      const h = await hold(listedCar, at(12), at(13), 'nodeposit@example.test');
      const b = await one('select deposit_status, total_sen from bookings where id = $1', [h.booking_id]);
      expect(b).toEqual({ deposit_status: 'not_required', total_sen: 12000 + 600 });
      await db.query('select public.release_booking_hold($1)', [h.booking_id]);
    } finally {
      await db.query('update vehicles set deposit_sen = 20000 where id = $1', [listedCar]);
    }
  });

  it('refuses a negative amount on a booking', async () => {
    const h = await hold(listedCar, at(15), at(16), 'negative@example.test');
    try {
      for (const column of ['service_fee_sen', 'commission_sen', 'host_earnings_sen', 'total_sen']) {
        await expect(db.query(`update bookings set ${column} = -1 where id = $1`, [h.booking_id])).rejects.toThrow(/check constraint/);
      }
    } finally {
      await db.query('select public.release_booking_hold($1)', [h.booking_id]);
    }
  });
});

describe('charging the total', () => {
  // A verified payment of `amount` for the hold, as the webhook records it.
  const pay = async (h: HoldResult, amount: number) =>
    (
      await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [
        h.booking_id, `cs_${h.reference}`, `pi_${h.reference}`, amount,
      ])
    ).r;
  let h2: HoldResult;
  // A booking as it looked before this release: the renter paid the rental
  // alone and the deposit was taken in person.
  let oldBooking: HoldResult;

  beforeAll(async () => {
    oldBooking = await hold(serenaUnit, at(3), at(4), 'old@example.test');
    await db.query(
      'update bookings set total_sen = rental_total_sen, deposit_online = false, service_fee_sen = 0, service_fee_pct = 0 where id = $1',
      [oldBooking.booking_id],
    );
  });

  it('confirms only when the amount paid is the total, and marks the deposit collected', async () => {
    const h = await hold(listedCar, at(12), at(14)); // total 45200
    expect(await pay(h, 24000)).toBe('needs_attention'); // the rental alone is not enough
    expect(await one('select attention_reason from bookings where id = $1', [h.booking_id])).toEqual({ attention_reason: 'amount_mismatch' });
    expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [h.booking_id])).rows).toHaveLength(0);
    h2 = await hold(listedCar, at(16), at(18));
    expect(await pay(h2, 45200)).toBe('paid');
    const b = await one('select deposit_status, payment_status from bookings where id = $1', [h2.booking_id]);
    expect(b).toEqual({ deposit_status: 'collected', payment_status: 'paid' });
    const d = await db.query('select kind, amount_sen, method from deposit_transactions where booking_id = $1', [h2.booking_id]);
    expect(d.rows).toEqual([{ kind: 'collected', amount_sen: 20000, method: 'online' }]);
  });

  it('names the deposit collected online in the payment audit entry', async () => {
    // h2: total 45200, of which a 20000 deposit paid online
    expect(await one("select metadata from audit_log where booking_id = $1 and action = 'payment.succeeded'", [h2.booking_id])).toEqual({
      metadata: { amount_sen: 45200, livemode: false, deposit_sen: 20000, deposit_online: true },
    });
  });

  it('records the deposit once when the payment is replayed', async () => {
    expect(await pay(h2, 45200)).toBe('already_paid');
    expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [h2.booking_id])).rows).toHaveLength(1);
  });

  it('still confirms a booking made before this release for its rental amount', async () => {
    // oldBooking: pending_payment, total_sen = rental_total_sen = 35000, deposit_online false, deposit_sen 50000
    expect(await pay(oldBooking, 35000)).toBe('paid');
    // No deposit came with this payment: it is taken at pickup.
    expect(await one("select metadata from audit_log where booking_id = $1 and action = 'payment.succeeded'", [oldBooking.booking_id])).toEqual({
      metadata: { amount_sen: 35000, livemode: false, deposit_sen: 0, deposit_online: false },
    });
    expect((await one<{ deposit_status: string }>('select deposit_status from bookings where id = $1', [oldBooking.booking_id])).deposit_status).toBe('due');
    expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [oldBooking.booking_id])).rows).toHaveLength(0);
  });

  it('records no deposit when the car asks for none', async () => {
    await db.query('update vehicles set deposit_sen = 0 where id = $1', [listedCar]);
    try {
      const h = await hold(listedCar, at(20), at(21), 'nodeposit-paid@example.test'); // 12000 + 600
      expect(await pay(h, 12600)).toBe('paid');
      expect(await one('select deposit_status from bookings where id = $1', [h.booking_id])).toEqual({ deposit_status: 'not_required' });
      expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [h.booking_id])).rows).toHaveLength(0);
    } finally {
      await db.query('update vehicles set deposit_sen = 20000 where id = $1', [listedCar]);
    }
  });
});

describe('refund purposes', () => {
  let admin: string;
  let renterA: string;
  let renterB: string;
  let paidBooking: string;
  let oldPaidBooking: string;
  let rentalRefundId: string;
  let depositRefundId: string;

  type RefundRequest = { refund_id: string; duplicate: boolean; status: string; provider?: string };
  const refund = async (bookingId: string, purpose: string, amount: number, key = `key-${crypto.randomUUID()}`) =>
    (
      await one<{ r: RefundRequest }>('select public.request_booking_refund($1,$2,$3,$4,$5,$6) as r', [
        bookingId, purpose, amount, 'Customer cancelled', key, admin,
      ])
    ).r;
  // A Billplz payment of `amount`: the checkout row is made first, as the app does, then the payment confirmed.
  const payByBillplz = async (bookingId: string, amount?: number) => {
    const bill = `bill_${bookingId}`;
    const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [bookingId]);
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [bookingId, bill, total_sen]);
    return (await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [bookingId, bill, bill, amount ?? total_sen])).r;
  };

  beforeAll(async () => {
    admin = await createUser(db, 'refund-admin@example.test', true);
    renterA = await createUser(db, 'refund-renter-a@example.test');
    renterB = await createUser(db, 'refund-renter-b@example.test');
    // rental 24000, service fee 1200, deposit 20000, all paid online
    paidBooking = (await hold(listedCar, at(22), at(24), 'paid@example.test')).booking_id;
    expect(await payByBillplz(paidBooking)).toBe('paid');
    // made before fees: the rental alone paid online, the deposit taken at pickup
    oldPaidBooking = (await hold(listedCar, at(26), at(27), 'oldpaid@example.test')).booking_id;
    await db.query(
      'update bookings set total_sen = rental_total_sen, deposit_online = false, service_fee_sen = 0, service_fee_pct = 0 where id = $1',
      [oldPaidBooking],
    );
    expect(await payByBillplz(oldPaidBooking)).toBe('paid');
    await db.query(
      `insert into renter_bank_details (user_id, bank_name, account_name, account_no)
       values ($1, 'Maybank', 'Aina Test', '1234567890'), ($2, 'CIMB', 'Badrul Test', '9876543210')`,
      [renterA, renterB],
    );
  });

  it('caps each kind of refund at its own part of the payment', async () => {
    // paidBooking: rental 24000, service fee 1200, deposit 20000, all paid online
    await expect(refund(paidBooking, 'rental', 24001)).rejects.toThrow(/EXCEEDS_PAID/);
    await expect(refund(paidBooking, 'service_fee', 1201)).rejects.toThrow(/EXCEEDS_PAID/);
    await expect(refund(paidBooking, 'deposit', 20001)).rejects.toThrow(/EXCEEDS_PAID/);
    await refund(paidBooking, 'deposit', 20000, 'k1');
    await expect(refund(paidBooking, 'deposit', 1, 'k2')).rejects.toThrow(/EXCEEDS_PAID/);
    depositRefundId = (await one<{ id: string }>("select id from refunds where idempotency_key = 'k1'")).id;
  });

  it('records the purpose and returns the first result for a repeated key', async () => {
    const again = await refund(paidBooking, 'deposit', 20000, 'k1');
    expect(again).toMatchObject({ refund_id: depositRefundId, duplicate: true, status: 'pending' });
    expect(await one('select purpose, status from refunds where id = $1', [depositRefundId])).toEqual({ purpose: 'deposit', status: 'pending' });
    await expect(refund(paidBooking, 'tip', 100)).rejects.toThrow(/INVALID_PURPOSE/);
  });

  it('returning the deposit does not mark the rental as refunded', async () => {
    await db.query("select public.complete_manual_refund($1, 'TRX-1', $2)", [depositRefundId, admin]);
    const b = await one('select payment_status, refunded_sen, deposit_status from bookings where id = $1', [paidBooking]);
    expect(b).toEqual({ payment_status: 'paid', refunded_sen: 0, deposit_status: 'settled' });
  });

  it('records the returned deposit once, against the refund, with the transfer details on the refund', async () => {
    const d = await db.query("select amount_sen, idempotency_key from deposit_transactions where booking_id = $1 and kind = 'returned'", [paidBooking]);
    expect(d.rows).toEqual([{ amount_sen: 20000, idempotency_key: `deposit-refund:${depositRefundId}` }]);
    const r = await one<{ status: string; transfer_reference: string; completed_by: string; done: boolean }>(
      'select status, transfer_reference, completed_by, completed_at is not null as done from refunds where id = $1',
      [depositRefundId],
    );
    expect(r).toEqual({ status: 'succeeded', transfer_reference: 'TRX-1', completed_by: admin, done: true });
    expect(await one("select public.record_deposit_refund($1, $2) as r", [depositRefundId, admin])).toEqual({ r: 'duplicate' });
  });

  it('completes a manual refund once and needs a reference', async () => {
    rentalRefundId = (await refund(paidBooking, 'rental', 24000)).refund_id;
    await expect(db.query("select public.complete_manual_refund($1, '  ', $2)", [rentalRefundId, admin])).rejects.toThrow(/REFERENCE_REQUIRED/);
    expect((await one("select public.complete_manual_refund($1, 'TRX-2', $2) as r", [rentalRefundId, admin])).r).toBe('completed');
    expect((await one("select public.complete_manual_refund($1, 'TRX-2', $2) as r", [rentalRefundId, admin])).r).toBe('duplicate');
    expect(await one('select payment_status, refunded_sen from bookings where id = $1', [paidBooking])).toEqual({
      payment_status: 'partially_refunded',
      refunded_sen: 24000,
    });
  });

  it('marks the payment refunded once the rental and the service fee are both back', async () => {
    const fee = (await refund(paidBooking, 'service_fee', 1200)).refund_id;
    await db.query("select public.complete_manual_refund($1, 'TRX-3', $2)", [fee, admin]);
    expect(await one('select payment_status, refunded_sen from bookings where id = $1', [paidBooking])).toEqual({
      payment_status: 'refunded',
      refunded_sen: 25200,
    });
  });

  it('refuses a deposit refund on a booking whose deposit was taken at pickup', async () => {
    await expect(refund(oldPaidBooking, 'deposit', 100)).rejects.toThrow(/NOT_ONLINE_DEPOSIT/);
  });

  it('caps a deposit refund at what is left after deductions', async () => {
    const b = (await hold(listedCar, at(28), at(29), 'deducted@example.test')).booking_id;
    expect(await payByBillplz(b)).toBe('paid');
    await db.query("select public.record_deposit_transaction($1, 'deduction', 5000, null, 'Scratch on the door', 'deduct-1', $2)", [b, admin]);
    await expect(refund(b, 'deposit', 15001)).rejects.toThrow(/EXCEEDS_PAID/);
    const r = await refund(b, 'deposit', 15000);
    await db.query("select public.complete_manual_refund($1, 'TRX-4', $2)", [r.refund_id, admin]);
    expect(await one('select deposit_status from bookings where id = $1', [b])).toEqual({ deposit_status: 'settled' });
  });

  it('caps a deposit refund at what is left after deposit returned by hand', async () => {
    const b = (await hold(listedCar, at(34), at(35), 'handreturn@example.test')).booking_id; // deposit 20000 online
    expect(await payByBillplz(b)).toBe('paid');
    await db.query("select public.record_deposit_transaction($1, 'returned', 5000, 'cash', null, 'hand-return-1', $2)", [b, admin]);
    await expect(refund(b, 'deposit', 15001)).rejects.toThrow(/EXCEEDS_PAID/);
    expect(await refund(b, 'deposit', 15000)).toMatchObject({ duplicate: false, status: 'pending' });
  });

  it('never refunds more than was received, and a full refund of it marks the payment refunded', async () => {
    // Paid less than the total: the booking needs attention and only what came in can go back.
    const b = (await hold(listedCar, at(30), at(31), 'short@example.test')).booking_id; // rental 12000, fee 600
    expect(await payByBillplz(b, 10000)).toBe('needs_attention');
    await expect(refund(b, 'rental', 10001)).rejects.toThrow(/EXCEEDS_PAID/);
    const r = await refund(b, 'rental', 10000);
    await expect(refund(b, 'service_fee', 1)).rejects.toThrow(/EXCEEDS_PAID/);
    await db.query("select public.complete_manual_refund($1, 'TRX-5', $2)", [r.refund_id, admin]);
    expect(await one('select payment_status, refunded_sen from bookings where id = $1', [b])).toEqual({ payment_status: 'refunded', refunded_sen: 10000 });
  });

  it('leaves a card refund to Stripe', async () => {
    const h = await hold(listedCar, at(32), at(33), 'card@example.test');
    const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [h.booking_id]);
    await db.query('select public.record_payment_success($1,$2,$3,$4)', [h.booking_id, `cs_${h.reference}`, `pi_${h.reference}`, total_sen]);
    const r = await refund(h.booking_id, 'rental', 1000);
    expect(r).toMatchObject({ provider: 'stripe', status: 'pending' });
    await expect(db.query("select public.complete_manual_refund($1, 'TRX-6', $2)", [r.refund_id, admin])).rejects.toThrow(/NOT_MANUAL/);
  });

  it('lets a renter read only their own bank details', async () => {
    const r = await asUser(db, renterA, () => db.query<{ user_id: string }>('select user_id from renter_bank_details'));
    expect(r.rows.map((x) => x.user_id)).toEqual([renterA]);
  });

  it('lets a renter write no bank details directly (the server checks and audits every save), and an admin read them all', async () => {
    const renterC = await createUser(db, 'refund-renter-c@example.test');
    await asUser(db, renterC, async () => {
      // Even their own: saving goes through saveBankDetailsAction, which validates the number and audits the save.
      await expect(
        db.query("insert into renter_bank_details (user_id, bank_name, account_name, account_no) values ($1, 'RHB', 'Chong Test', '5555555555')", [renterC]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        db.query("insert into renter_bank_details (user_id, bank_name, account_name, account_no) values ($1, 'X', 'X', '1')", [renterB]),
      ).rejects.toThrow(/permission denied/);
      await expect(db.query("update renter_bank_details set bank_name = 'X' where user_id = $1", [renterA])).rejects.toThrow(/permission denied/);
      await expect(db.query('delete from renter_bank_details where user_id = $1', [renterC])).rejects.toThrow(/permission denied/);
    });
    await asUser(db, renterA, async () => {
      await expect(db.query("update renter_bank_details set bank_name = 'Public Bank' where user_id = $1", [renterA])).rejects.toThrow(/permission denied/);
    });
    expect(await one('select bank_name from renter_bank_details where user_id = $1', [renterA])).toEqual({ bank_name: 'Maybank' });
    // What the server writes with the service role, the renter then reads.
    await db.query("insert into renter_bank_details (user_id, bank_name, account_name, account_no) values ($1, 'RHB', 'Chong Test', '5555555555')", [renterC]);
    const own = await asUser(db, renterC, () => db.query('select bank_name from renter_bank_details'));
    expect(own.rows).toEqual([{ bank_name: 'RHB' }]);
    const seen = await asUser(db, admin, () => db.query('select user_id from renter_bank_details'));
    expect(seen.rows).toHaveLength(3);
    const anon = await asUser(db, null, () => db.query('select user_id from renter_bank_details').catch((e: Error) => e));
    expect(anon).toBeInstanceOf(Error);
  });

  it('keeps the refund functions to the server', async () => {
    for (const fn of [
      'public.request_booking_refund(uuid, text, int, text, text, uuid)',
      'public.complete_manual_refund(uuid, text, uuid)',
      'public.record_deposit_refund(uuid, uuid)',
    ]) {
      const p = await one(
        `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed,
                has_function_privilege('service_role', $1, 'execute') as service`,
        [fn],
      );
      expect(p, fn).toEqual({ anon: false, authed: false, service: true });
    }
  });
});

describe('returning the deposit', () => {
  let admin: string;
  const payByBillplz = async (bookingId: string) => {
    const bill = `bill_${bookingId}`;
    const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [bookingId]);
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [bookingId, bill, total_sen]);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [bookingId, bill, bill, total_sen])).r).toBe('paid');
  };
  const refund = async (bookingId: string, amount: number, actor: string | null = admin) =>
    (
      await one<{ r: { refund_id: string } }>("select public.request_booking_refund($1, 'deposit', $2, 'Deposit returned', $3, $4) as r", [
        bookingId, amount, `key-${crypto.randomUUID()}`, actor,
      ])
    ).r.refund_id;
  const deduct = (bookingId: string, amount: number) =>
    db.query("select public.record_deposit_transaction($1, 'deduction', $2, null, 'Scratch on the door', $3, $4)", [bookingId, amount, `deduct-${crypto.randomUUID()}`, admin]);
  const settle = async (bookingId: string) => (await one<{ r: string }>('select public.settle_used_deposit($1, null) as r', [bookingId])).r;
  // A booking of the listed car (deposit 20000, paid online through Billplz) on days `day`..`day + 1`.
  const paidBooking = async (day: number) => {
    const b = (await hold(listedCar, at(day), at(day + 1), `release-${day}@example.test`)).booking_id;
    await payByBillplz(b);
    return b;
  };

  beforeAll(async () => {
    admin = await createUser(db, 'release-admin@example.test', true);
  });

  it('adds the release columns with nothing scheduled and nothing held', async () => {
    const b = await paidBooking(40);
    expect(await one('select deposit_release_at, deposit_hold from bookings where id = $1', [b])).toEqual({
      deposit_release_at: null,
      deposit_hold: false,
    });
  });

  it('keeps the reason for a hold out of every column the renter can read: it is only in the admin-only audit log', async () => {
    const renter = await createUser(db, 'hold-reason-renter@example.test');
    const b = await paidBooking(48);
    await db.query('update bookings set renter_id = $1 where id = $2', [renter, b]);
    const reason = 'Admin only: renter seemed to have damaged the bumper';
    // What the hold actions write: the flag on the booking, the reason in the audit entry.
    await db.query('update bookings set deposit_hold = true where id = $1', [b]);
    await db.query(
      "insert into audit_log (actor_id, actor_role, action, booking_id, entity_type, entity_id, metadata) values ($1, 'admin', 'deposit.held', $2, 'booking', $4, $3)",
      [admin, b, JSON.stringify({ by: 'admin', reason }), b],
    );
    const own = await asUser(db, renter, () => db.query<Record<string, unknown>>('select * from bookings where id = $1', [b]));
    expect(own.rows).toHaveLength(1);
    expect(Object.keys(own.rows[0])).not.toContain('deposit_hold_reason');
    expect(JSON.stringify(own.rows[0])).not.toContain(reason);
    expect(own.rows[0].deposit_hold).toBe(true);
    const audit = await asUser(db, renter, () => db.query('select metadata from audit_log where booking_id = $1', [b]));
    expect(audit.rows).toHaveLength(0);
    expect((await asUser(db, admin, () => db.query("select metadata from audit_log where booking_id = $1 and action = 'deposit.held'", [b]))).rows).toEqual([{ metadata: { by: 'admin', reason } }]);
  });

  it('lowers the deposit refund cap by a deduction', async () => {
    const b = await paidBooking(42);
    await deduct(b, 12000);
    await expect(refund(b, 8001)).rejects.toThrow(/EXCEEDS_PAID/);
    await refund(b, 8000);
  });

  it('settles a deposit with nothing left once no refund of it is pending, and says why otherwise', async () => {
    const b = await paidBooking(44);
    await deduct(b, 12000);
    expect(await settle(b)).toBe('left');
    const pending = await refund(b, 8000);
    expect(await settle(b)).toBe('pending');
    // The refund went through at Stripe, but its returned deposit was never recorded.
    await db.query("update refunds set status = 'succeeded' where id = $1", [pending]);
    expect(await settle(b)).toBe('settled');
    expect(await one('select deposit_status from bookings where id = $1', [b])).toEqual({ deposit_status: 'settled' });
    expect(await one("select actor_id, actor_role from audit_log where booking_id = $1 and action = 'deposit.settled'", [b])).toEqual({
      actor_id: null,
      actor_role: 'system',
    });
    expect(await settle(b)).toBe('skipped');
  });

  it('refuses a deduction from deposit already promised back by a queued release refund', async () => {
    const b = await paidBooking(80);
    // The scheduled task queued the whole deposit back (a bank transfer still to be made).
    const release = await refund(b, 20000);
    await expect(deduct(b, 1)).rejects.toThrow(/EXCEEDS_COLLECTED/);
    // Once that refund failed (or was cancelled) the deposit can be deducted from again.
    await db.query("update refunds set status = 'failed' where id = $1", [release]);
    await deduct(b, 5000);
    // A refund of part of it leaves only the rest to deduct from.
    await refund(b, 10000);
    await expect(deduct(b, 5001)).rejects.toThrow(/EXCEEDS_COLLECTED/);
    await deduct(b, 5000);
    expect((await db.query("select 1 from deposit_transactions where booking_id = $1 and kind = 'deduction'", [b])).rows).toHaveLength(2);
    // Replaced in place: still for the server only.
    const p = await one(
      `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed,
              has_function_privilege('service_role', $1, 'execute') as service`,
      ['public.record_deposit_transaction(uuid, text, int, text, text, text, uuid)'],
    );
    expect(p).toEqual({ anon: false, authed: false, service: true });
  });

  it('caps a deduction on a deposit taken in person at what was collected, as before', async () => {
    const b = await paidBooking(82);
    await db.query("update bookings set deposit_online = false, deposit_status = 'due' where id = $1", [b]);
    await db.query("delete from deposit_transactions where booking_id = $1", [b]);
    await db.query("select public.record_deposit_transaction($1, 'collected', 20000, 'cash', null, $2, $3)", [b, `collect-${b}`, admin]);
    await expect(deduct(b, 20001)).rejects.toThrow(/EXCEEDS_COLLECTED/);
    await deduct(b, 20000);
    expect(await one('select deposit_status from bookings where id = $1', [b])).toEqual({ deposit_status: 'settled' });
  });

  it('names the system, not an admin, as the one who asked for a refund with no actor', async () => {
    const b = await paidBooking(46);
    const bySystem = await refund(b, 5000, null);
    const byAdmin = await refund(b, 5000);
    const roles = await db.query<{ entity_id: string; actor_role: string }>("select entity_id, actor_role from audit_log where action = 'refund.requested' and booking_id = $1", [b]);
    expect(Object.fromEntries(roles.rows.map((r) => [r.entity_id, r.actor_role]))).toEqual({ [bySystem]: 'system', [byAdmin]: 'admin' });
  });

  it('keeps settling a deposit to the server', async () => {
    const p = await one(
      `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed,
              has_function_privilege('service_role', $1, 'execute') as service`,
      ['public.settle_used_deposit(uuid, uuid)'],
    );
    expect(p).toEqual({ anon: false, authed: false, service: true });
  });
});

describe('cancelling a paid booking', () => {
  let admin: string;
  const payByBillplz = async (bookingId: string) => {
    const bill = `bill_${bookingId}`;
    const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [bookingId]);
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [bookingId, bill, total_sen]);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [bookingId, bill, bill, total_sen])).r).toBe('paid');
  };
  const cancel = async (bookingId: string) => (await one<{ r: boolean }>("select public.cancel_booking($1, 'Customer request', $2) as r", [bookingId, admin])).r;
  const schedule = async (bookingId: string) => (await one<{ r: string }>('select public.schedule_cancelled_deposit_release($1, $2) as r', [bookingId, admin])).r;
  const booking = (bookingId: string) =>
    one<{ status: string; deposit_status: string; due: boolean | null; deposit_hold: boolean; payment_status: string }>(
      'select status, deposit_status, deposit_release_at <= now() as due, deposit_hold, payment_status from bookings where id = $1',
      [bookingId],
    );

  beforeAll(async () => {
    admin = await createUser(db, 'cancel-admin@example.test', true);
  });

  it('makes the online deposit due back at once, lifting a hold, through the normal release', async () => {
    const b = (await hold(listedCar, at(90), at(91), 'cancel-paid@example.test')).booking_id; // rental 12000, fee 600, deposit 20000
    await payByBillplz(b);
    await db.query('update bookings set deposit_hold = true where id = $1', [b]);
    // Not cancelled yet: nothing to schedule.
    expect(await schedule(b)).toBe('skipped');
    expect(await cancel(b)).toBe(true);
    expect(await schedule(b)).toBe('scheduled');
    expect(await booking(b)).toMatchObject({ status: 'cancelled', deposit_status: 'collected', due: true, deposit_hold: false });
    expect(await one("select actor_id, metadata->>'by' as by, metadata->>'was_held' as was_held from audit_log where booking_id = $1 and action = 'deposit.release_scheduled'", [b])).toEqual({
      actor_id: admin, by: 'cancellation', was_held: 'true',
    });
    // Asked again (a second click, or the scheduled task's catch-up): nothing more.
    expect(await schedule(b)).toBe('already');
    expect((await db.query("select 1 from audit_log where booking_id = $1 and action = 'deposit.release_scheduled'", [b])).rows).toHaveLength(1);

    // The scheduled task's release: the deposit refund needs no return of the car.
    const release = (
      await one<{ r: { refund_id: string; status: string } }>(
        "select public.request_booking_refund($1, 'deposit', 20000, 'Deposit returned', $2, null) as r",
        [b, `deposit-release:${b}`],
      )
    ).r;
    expect(release.status).toBe('pending');
    await db.query("update bookings set deposit_release_at = null where id = $1", [b]);
    await db.query("select public.complete_manual_refund($1, 'TRX-C1', $2)", [release.refund_id, admin]);
    expect(await booking(b)).toMatchObject({ deposit_status: 'settled', payment_status: 'paid' });
    // The rental and the service fee are refunded on their own, as before.
    for (const [purpose, amount] of [['rental', 12000], ['service_fee', 600]] as const) {
      const r = (await one<{ r: { refund_id: string } }>('select public.request_booking_refund($1,$2,$3,$4,$5,$6) as r', [b, purpose, amount, 'Cancelled', `c-${purpose}-${b}`, admin])).r;
      await db.query("select public.complete_manual_refund($1, $2, $3)", [r.refund_id, `TRX-C-${purpose}`, admin]);
    }
    expect(await one('select payment_status, refunded_sen from bookings where id = $1', [b])).toEqual({ payment_status: 'refunded', refunded_sen: 12600 });
  });

  it('leaves alone a booking whose deposit was taken in person, or never paid', async () => {
    const old = (await hold(listedCar, at(93), at(94), 'cancel-old@example.test')).booking_id;
    await db.query('update bookings set total_sen = rental_total_sen, deposit_online = false, service_fee_sen = 0, service_fee_pct = 0 where id = $1', [old]);
    await payByBillplz(old);
    expect(await cancel(old)).toBe(true);
    expect(await schedule(old)).toBe('skipped');
    const unpaid = (await hold(listedCar, at(96), at(97), 'cancel-unpaid@example.test')).booking_id;
    await db.query("update bookings set status = 'confirmed' where id = $1", [unpaid]);
    expect(await cancel(unpaid)).toBe(true);
    expect(await schedule(unpaid)).toBe('skipped');
    for (const id of [old, unpaid]) expect((await booking(id)).due).toBeNull();
  });

  it('keeps scheduling a cancelled deposit to the server', async () => {
    const p = await one(
      `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed,
              has_function_privilege('service_role', $1, 'execute') as service`,
      ['public.schedule_cancelled_deposit_release(uuid, uuid)'],
    );
    expect(p).toEqual({ anon: false, authed: false, service: true });
  });
});

describe('cancelling a refund waiting for a bank transfer', () => {
  let admin: string;
  const payByBillplz = async (bookingId: string) => {
    const bill = `bill_${bookingId}`;
    const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [bookingId]);
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [bookingId, bill, total_sen]);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [bookingId, bill, bill, total_sen])).r).toBe('paid');
  };
  const refund = async (bookingId: string, purpose: string, amount: number, key = `key-${crypto.randomUUID()}`) =>
    (await one<{ r: { refund_id: string; status: string } }>('select public.request_booking_refund($1,$2,$3,$4,$5,$6) as r', [bookingId, purpose, amount, 'Returned', key, null])).r;
  const cancelRefund = async (refundId: string, reason = 'Wrong amount typed') =>
    (await one<{ r: string }>('select public.cancel_manual_refund($1, $2, $3) as r', [refundId, reason, admin])).r;

  beforeAll(async () => {
    admin = await createUser(db, 'cancel-refund-admin@example.test', true);
  });

  it('marks a pending bank-transfer refund failed with the reason, once, keeping the row and the audit trail', async () => {
    const b = (await hold(listedCar, at(100), at(101), 'cancel-refund@example.test')).booking_id;
    await payByBillplz(b);
    const release = await refund(b, 'deposit', 20000, `deposit-release:${b}`);
    await expect(db.query('select public.cancel_manual_refund($1, $2, $3)', [release.refund_id, '  ', admin])).rejects.toThrow(/REASON_REQUIRED/);
    expect(await cancelRefund(release.refund_id)).toBe('cancelled');
    expect(await one('select status, failure_reason from refunds where id = $1', [release.refund_id])).toEqual({
      status: 'failed', failure_reason: 'cancelled: Wrong amount typed',
    });
    expect(await cancelRefund(release.refund_id)).toBe('duplicate');
    expect((await db.query('select 1 from refunds where booking_id = $1', [b])).rows).toHaveLength(1);
    expect(await one("select actor_id, actor_role, entity_id, metadata from audit_log where booking_id = $1 and action = 'refund.cancelled'", [b])).toEqual({
      actor_id: admin, actor_role: 'admin', entity_id: release.refund_id,
      metadata: { amount_sen: 20000, purpose: 'deposit', reason: 'Wrong amount typed' },
    });

    // The deposit is reachable again: nothing is pending, so it can be deducted from, refunded under the next
    // release key (one failed release refund: ':1') and settled.
    expect(await one('select public.settle_used_deposit($1, null) as r', [b])).toEqual({ r: 'left' });
    await db.query("select public.record_deposit_transaction($1, 'deduction', 5000, null, 'Scratch', $2, $3)", [b, `cr-deduct-${b}`, admin]);
    const again = await refund(b, 'deposit', 15000, `deposit-release:${b}:1`);
    expect(again.status).toBe('pending');
    await db.query("select public.complete_manual_refund($1, 'TRX-CR1', $2)", [again.refund_id, admin]);
    expect(await one('select deposit_status, payment_status, refunded_sen from bookings where id = $1', [b])).toEqual({
      deposit_status: 'settled', payment_status: 'paid', refunded_sen: 0,
    });
  });

  it('keeps the payment status right after a cancelled rental refund', async () => {
    const b = (await hold(listedCar, at(103), at(104), 'cancel-refund-rental@example.test')).booking_id;
    await payByBillplz(b);
    const paidPart = await refund(b, 'rental', 2000);
    await db.query("select public.complete_manual_refund($1, 'TRX-CR2', $2)", [paidPart.refund_id, admin]);
    const wrong = await refund(b, 'rental', 10000);
    expect(await cancelRefund(wrong.refund_id)).toBe('cancelled');
    expect(await one('select payment_status, refunded_sen from bookings where id = $1', [b])).toEqual({ payment_status: 'partially_refunded', refunded_sen: 2000 });
    // The cancelled amount no longer counts against the cap.
    expect((await refund(b, 'rental', 10000)).status).toBe('pending');
  });

  it('refuses a card refund, a paid refund and an unknown one', async () => {
    const h = await hold(listedCar, at(106), at(107), 'cancel-refund-card@example.test');
    const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [h.booking_id]);
    await db.query('select public.record_payment_success($1,$2,$3,$4)', [h.booking_id, `cs_${h.reference}`, `pi_${h.reference}`, total_sen]);
    const card = await refund(h.booking_id, 'rental', 1000);
    await expect(cancelRefund(card.refund_id)).rejects.toThrow(/NOT_MANUAL/);
    const b = (await hold(listedCar, at(109), at(110), 'cancel-refund-paid@example.test')).booking_id;
    await payByBillplz(b);
    const paid = await refund(b, 'rental', 1000);
    await db.query("select public.complete_manual_refund($1, 'TRX-CR3', $2)", [paid.refund_id, admin]);
    await expect(cancelRefund(paid.refund_id)).rejects.toThrow(/NOT_PENDING/);
    await expect(cancelRefund(crypto.randomUUID())).rejects.toThrow(/NOT_FOUND/);
  });

  it('keeps cancelling a refund to the server', async () => {
    const p = await one(
      `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed,
              has_function_privilege('service_role', $1, 'execute') as service`,
      ['public.cancel_manual_refund(uuid, text, uuid)'],
    );
    expect(p).toEqual({ anon: false, authed: false, service: true });
  });
});

describe("the scheduled task's catch-up on deposits with no release time", () => {
  let admin: string;
  const payByBillplz = async (bookingId: string) => {
    const bill = `bill_${bookingId}`;
    const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [bookingId]);
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [bookingId, bill, total_sen]);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [bookingId, bill, bill, total_sen])).r).toBe('paid');
  };
  // A paid, returned booking of the business's car (deposit 50000 online, no host earning) with no release time,
  // as a failed schedule leaves it.
  const returnedBooking = async (day: number) => {
    const b = (await hold(serenaUnit, at(day), at(day + 1), `catchup-${day}@example.test`)).booking_id;
    await payByBillplz(b);
    await db.query("update bookings set rental_status = 'returned' where id = $1", [b]);
    return b;
  };
  const refund = async (bookingId: string, amount: number, key = `key-${crypto.randomUUID()}`) =>
    (await one<{ r: { refund_id: string } }>("select public.request_booking_refund($1, 'deposit', $2, 'Returned', $3, null) as r", [bookingId, amount, key])).r.refund_id;
  const catchUp = async () => (await one<{ n: number }>('select public.schedule_missed_deposit_releases(20) as n')).n;
  const releaseAt = async (bookingId: string) =>
    (await one<{ at: string | null }>('select deposit_release_at as at from bookings where id = $1', [bookingId])).at;

  beforeAll(async () => {
    admin = await createUser(db, 'catchup-admin@example.test', true);
    // Catch-ups of earlier tests are done first, so the counts below are this test's own.
    await catchUp();
  });

  it('gives a returned deposit with no timer, no hold and no deposit refund queued or paid a release time, once', async () => {
    const lost = await returnedBooking(120);
    const held = await returnedBooking(122);
    await db.query('update bookings set deposit_hold = true where id = $1', [held]);
    const timed = await returnedBooking(124);
    await db.query("update bookings set deposit_release_at = now() + interval '1 hour' where id = $1", [timed]);
    // Partly deducted, the rest already queued for a bank transfer: not taken again.
    const queued = await returnedBooking(126);
    await db.query("select public.record_deposit_transaction($1, 'deduction', 5000, null, 'Scratch', $2, $3)", [queued, `cu-${queued}`, admin]);
    await refund(queued, 45000, `deposit-release:${queued}`);
    // Partly deducted, the rest already returned: settled, not taken again.
    const returned = await returnedBooking(128);
    await db.query("select public.record_deposit_transaction($1, 'deduction', 5000, null, 'Scratch', $2, $3)", [returned, `cu-${returned}`, admin]);
    await db.query("select public.complete_manual_refund($1, 'TRX-CU', $2)", [await refund(returned, 45000), admin]);
    // A card refund of the deposit that failed later (Stripe's refund.failed): taken again, for a new attempt.
    const failed = await returnedBooking(130);
    await db.query("update refunds set status = 'failed' where id = $1", [await refund(failed, 50000, `deposit-release:${failed}`)]);
    // Not returned yet: not taken.
    const out = (await hold(serenaUnit, at(132), at(133), 'catchup-out@example.test')).booking_id;
    await payByBillplz(out);

    const before = Date.now();
    expect(await catchUp()).toBe(2);
    const { deposit_release_hours } = await one<{ deposit_release_hours: number }>('select deposit_release_hours from app_settings');
    for (const b of [lost, failed]) {
      const at = Date.parse((await releaseAt(b))!);
      expect(at).toBeGreaterThanOrEqual(before + deposit_release_hours * 3600_000 - 1000);
      expect(await one("select actor_role, metadata->>'by' as by from audit_log where booking_id = $1 and action = 'deposit.release_scheduled'", [b])).toEqual({
        actor_role: 'system', by: 'catch_up',
      });
    }
    for (const b of [held, queued, returned, out]) expect(await releaseAt(b)).toBeNull();
    expect(await catchUp()).toBe(0);
  });

  it("makes a cancelled booking's online deposit due back at once when its cancel step did not", async () => {
    const b = (await hold(listedCar, at(134), at(135), 'catchup-cancel@example.test')).booking_id;
    await payByBillplz(b);
    expect((await one<{ r: boolean }>("select public.cancel_booking($1, 'test', null) as r", [b])).r).toBe(true);
    expect(await catchUp()).toBe(1);
    expect(Date.parse((await releaseAt(b))!)).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('keeps the catch-up to the server', async () => {
    const p = await one(
      `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed,
              has_function_privilege('service_role', $1, 'execute') as service`,
      ['public.schedule_missed_deposit_releases(int)'],
    );
    expect(p).toEqual({ anon: false, authed: false, service: true });
  });
});

describe('payments that arrive late or after a cancellation', () => {
  let admin: string;

  beforeAll(async () => {
    admin = await createUser(db, 'late-admin@example.test', true);
  });

  it('re-secures an expired hold for a late payment of the total and records the online deposit', async () => {
    const h = await hold(listedCar, at(140), at(141), 'late-online@example.test'); // total 32600, deposit 20000
    expect((await one<{ r: boolean }>('select public.release_booking_hold($1) as r', [h.booking_id])).r).toBe(true);
    expect(await one('select status from bookings where id = $1', [h.booking_id])).toEqual({ status: 'expired' });
    const paid = await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [h.booking_id, `cs_${h.reference}`, `pi_${h.reference}`, 32600]);
    expect(paid.r).toBe('paid');
    expect(await one('select status, payment_status, deposit_status from bookings where id = $1', [h.booking_id])).toEqual({
      status: 'confirmed', payment_status: 'paid', deposit_status: 'collected',
    });
    expect((await db.query("select kind, amount_sen, method from deposit_transactions where booking_id = $1", [h.booking_id])).rows).toEqual([
      { kind: 'collected', amount_sen: 20000, method: 'online' },
    ]);
    expect((await db.query("select 1 from occupancy where booking_id = $1 and kind = 'booking'", [h.booking_id])).rows).toHaveLength(1);
  });

  it('records no deposit for a payment on a cancelled booking, and lets the rental, the service fee and the deposit all be refunded in full', async () => {
    const b = (await hold(listedCar, at(143), at(144), 'paid-cancelled@example.test')).booking_id; // rental 12000, fee 600, deposit 20000
    expect((await one<{ r: boolean }>("select public.cancel_booking($1, 'Customer changed plans', $2) as r", [b, admin])).r).toBe(true);
    const bill = `bill_${b}`;
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, 32600, 'open')", [b, bill]);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [b, bill, bill, 32600])).r).toBe('needs_attention');
    expect(await one('select payment_status, attention_reason, deposit_status from bookings where id = $1', [b])).toEqual({
      payment_status: 'needs_attention', attention_reason: 'paid_after_cancellation', deposit_status: 'due',
    });
    expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [b])).rows).toHaveLength(0);
    // Nothing is due back automatically: the deposit was never recorded as held.
    expect((await one<{ r: string }>('select public.schedule_cancelled_deposit_release($1, $2) as r', [b, admin])).r).toBe('skipped');

    for (const [purpose, amount] of [['rental', 12000], ['service_fee', 600], ['deposit', 20000]] as const) {
      const r = (await one<{ r: { refund_id: string } }>('select public.request_booking_refund($1,$2,$3,$4,$5,$6) as r', [b, purpose, amount, 'Paid after cancelling', `late-${purpose}-${b}`, admin])).r;
      await db.query("select public.complete_manual_refund($1, $2, $3)", [r.refund_id, `TRX-L-${purpose}`, admin]);
    }
    await expect(
      db.query("select public.request_booking_refund($1, 'rental', 1, 'More', $2, $3)", [b, `late-more-${b}`, admin]),
    ).rejects.toThrow(/EXCEEDS_PAID/);
    expect(await one("select coalesce(sum(amount_sen), 0)::int as sen from refunds where booking_id = $1 and status = 'succeeded'", [b])).toEqual({ sen: 32600 });
    expect(await one('select payment_status, refunded_sen, deposit_status from bookings where id = $1', [b])).toEqual({
      payment_status: 'refunded', refunded_sen: 12600, deposit_status: 'settled',
    });
  });
});

describe('the host ledger', () => {
  let admin: string;
  let userA: string;
  let userB: string;
  let returnedBooking: string;
  let secondReturnedBooking: string;

  // A paid booking of the listed car, or the car given (rental 24000, commission 2400, host earnings 21600), that has been returned.
  const returned = async (day: number, car = listedCar) => {
    const h = await hold(car, at(day), at(day + 2), `ledger-${day}@example.test`);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [h.booking_id, `cs_${h.reference}`, `pi_${h.reference}`, 45200])).r).toBe('paid');
    await db.query("update bookings set rental_status = 'returned' where id = $1", [h.booking_id]);
    return h.booking_id;
  };

  beforeAll(async () => {
    admin = await createUser(db, 'ledger-admin@example.test', true);
    userA = (await one<{ user_id: string }>('select user_id from hosts where id = $1', [hostA])).user_id;
    userB = await createUser(db, 'ledger-b@example.test');
    await createHost(db, userB);
    returnedBooking = await returned(50);
    secondReturnedBooking = await returned(53);
  });

  it('records one earning per returned booking', async () => {
    expect((await one('select public.record_host_earning($1) as r', [returnedBooking])).r).toBe('recorded');
    expect((await one('select public.record_host_earning($1) as r', [returnedBooking])).r).toBe('duplicate');
    expect((await one('select public.host_balance($1) as b', [hostA])).b).toBe(21600);
    expect(await one("select host_id, kind, amount_sen, idempotency_key, payout_id from host_ledger where booking_id = $1", [returnedBooking])).toEqual({
      host_id: hostA, kind: 'earning', amount_sen: 21600, idempotency_key: `earning:${returnedBooking}`, payout_id: null,
    });
    expect(await one("select actor_role, metadata from audit_log where booking_id = $1 and action = 'host_earning.recorded'", [returnedBooking])).toEqual({
      actor_role: 'system', metadata: { host_id: hostA, amount_sen: 21600 },
    });
  });

  it('pays out everything payable once, and nothing the second time', async () => {
    const p = (await one<{ r: { amount_sen: number; entries: number } }>("select public.record_host_payout($1, 'TRX-9', '', $2) as r", [hostA, admin])).r;
    expect(p).toMatchObject({ amount_sen: 21600, entries: 1 });
    await expect(db.query("select public.record_host_payout($1, 'TRX-9', '', $2)", [hostA, admin])).rejects.toThrow(/NOTHING_TO_PAY/);
    expect((await one('select public.host_balance($1) as b', [hostA])).b).toBe(0);
  });

  it('stamps the paid entries with their payout', async () => {
    const payout = await one<{ id: string; amount_sen: number; reference: string; note: string | null; paid_by: string }>(
      "select id, amount_sen, reference, note, paid_by from host_payouts where host_id = $1 and reference = 'TRX-9'",
      [hostA],
    );
    expect(payout).toMatchObject({ amount_sen: 21600, reference: 'TRX-9', note: null, paid_by: admin });
    expect((await one('select payout_id from host_ledger where booking_id = $1', [returnedBooking])).payout_id).toBe(payout.id);
    // A paid earning is not recorded again.
    expect((await one('select public.record_host_earning($1) as r', [returnedBooking])).r).toBe('duplicate');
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
    const own = await asUser(db, userA, () => db.query<{ host_id: string }>('select host_id from host_ledger union all select host_id from host_payouts'));
    expect(own.rows.length).toBeGreaterThan(0);
    expect(new Set(own.rows.map((x) => x.host_id))).toEqual(new Set([hostA]));
    const seen = await asUser(db, admin, () => db.query('select 1 from host_ledger'));
    expect(seen.rows.length).toBeGreaterThan(0);
    await expect(asUser(db, null, () => db.query('select 1 from host_ledger'))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, null, () => db.query('select 1 from host_payouts'))).rejects.toThrow(/permission denied/);
  });

  it("keeps the admin's payout note, who paid and who made an entry from the host", async () => {
    await asUser(db, userA, async () => {
      for (const column of ['note', 'paid_by']) {
        await expect(db.query(`select ${column} from host_payouts`), column).rejects.toThrow(/permission denied/);
      }
      await expect(db.query('select * from host_payouts')).rejects.toThrow(/permission denied/);
      for (const column of ['created_by', 'idempotency_key']) {
        await expect(db.query(`select ${column} from host_ledger`), column).rejects.toThrow(/permission denied/);
      }
      // What the host's earnings page reads.
      const payouts = await db.query('select id, host_id, amount_sen, reference, paid_at from host_payouts');
      expect(payouts.rows.length).toBeGreaterThan(0);
      const ledger = await db.query('select id, host_id, booking_id, kind, amount_sen, payable_at, payout_id, note, created_at from host_ledger');
      expect(ledger.rows.length).toBeGreaterThan(0);
    });
    // An admin reads these through the service role, which still sees every column.
    expect(await one("select note, paid_by from host_payouts where reference = 'TRX-9'")).toEqual({ note: null, paid_by: admin });
  });

  it('lets no signed-in user write to the ledger or the payouts', async () => {
    await asUser(db, userA, async () => {
      await expect(
        db.query("insert into host_ledger (host_id, kind, amount_sen, idempotency_key) values ($1, 'adjustment', 100, 'mine')", [hostA]),
      ).rejects.toThrow(/permission denied/);
      await expect(db.query("insert into host_payouts (host_id, amount_sen, reference) values ($1, 100, 'X')", [hostA])).rejects.toThrow(/permission denied/);
      await expect(db.query('update host_ledger set amount_sen = 999999')).rejects.toThrow(/permission denied/);
    });
  });

  it('records nothing for the business host, or for a booking not returned yet', async () => {
    const h = await hold(serenaUnit, at(56), at(57), 'ledger-business@example.test');
    await db.query('select public.record_payment_success($1,$2,$3,$4)', [h.booking_id, `cs_${h.reference}`, `pi_${h.reference}`, 86750]);
    await expect(db.query('select public.record_host_earning($1)', [h.booking_id])).rejects.toThrow(/NOT_RETURNED/);
    await db.query("update bookings set rental_status = 'returned' where id = $1", [h.booking_id]);
    expect((await one('select public.record_host_earning($1) as r', [h.booking_id])).r).toBe('skipped');
    expect((await db.query('select 1 from host_ledger where booking_id = $1', [h.booking_id])).rows).toHaveLength(0);
    await expect(db.query('select public.record_host_earning(gen_random_uuid())')).rejects.toThrow(/NOT_FOUND/);
  });

  it('checks the kind, the sign and the note of an entry, and records each key once', async () => {
    const entry = (kind: string, amount: number, note = 'note', key = `k-${crypto.randomUUID()}`, booking: string | null = null) =>
      db.query('select public.record_host_ledger_entry($1, $2, $3, $4, $5, $6, $7) as r', [hostA, booking, kind, amount, note, key, admin]);
    await expect(entry('earning', 100)).rejects.toThrow(/INVALID_KIND/);
    await expect(entry('deposit_award', -100)).rejects.toThrow(/INVALID_AMOUNT/);
    await expect(entry('deposit_award', 0)).rejects.toThrow(/INVALID_AMOUNT/);
    await expect(entry('penalty', 100)).rejects.toThrow(/INVALID_AMOUNT/);
    await expect(entry('adjustment', 0)).rejects.toThrow(/INVALID_AMOUNT/);
    await expect(entry('adjustment', 100, '  ')).rejects.toThrow(/NOTE_REQUIRED/);
    // A booking named on an entry must be one of the host's.
    const business = await one<{ id: string }>("select id from bookings where customer_email = 'ledger-business@example.test'");
    await expect(entry('adjustment', 100, 'x', undefined, business.id)).rejects.toThrow(/NOT_FOUND/);
    const businessHost = (await one<{ id: string }>('select id from hosts where is_business')).id;
    await expect(
      db.query("select public.record_host_ledger_entry($1, null, 'adjustment', 100, 'x', 'biz-1', $2)", [businessHost, admin]),
    ).rejects.toThrow(/BUSINESS_HOST/);

    expect((await entry('adjustment', -250, 'Rental refunded in part', 'adj-1')).rows[0]).toEqual({ r: 'recorded' });
    expect((await entry('adjustment', -250, 'Rental refunded in part', 'adj-1')).rows[0]).toEqual({ r: 'duplicate' });
    expect((await entry('deposit_award', 1200, 'Scratch repaired', 'award-1', secondReturnedBooking)).rows[0]).toEqual({ r: 'recorded' });
    expect((await one('select public.host_balance($1) as b', [hostA])).b).toBe(16600 - 250 + 1200);
    expect(await one("select created_by, note from host_ledger where idempotency_key = 'adj-1'")).toEqual({ created_by: admin, note: 'Rental refunded in part' });
  });

  it('refuses a payout without a reference, and leaves out entries not payable yet', async () => {
    await expect(db.query("select public.record_host_payout($1, '  ', '', $2)", [hostA, admin])).rejects.toThrow(/REFERENCE_REQUIRED/);
    await db.query(
      "insert into host_ledger (host_id, kind, amount_sen, payable_at, note, idempotency_key) values ($1, 'adjustment', 999, now() + interval '1 day', 'later', 'later-1')",
      [hostA],
    );
    expect((await one('select public.host_balance($1) as b', [hostA])).b).toBe(17550);
    const p = (await one<{ r: { amount_sen: number; entries: number } }>("select public.record_host_payout($1, 'TRX-11', 'Second transfer', $2) as r", [hostA, admin])).r;
    expect(p).toMatchObject({ amount_sen: 17550, entries: 4 });
    expect((await one("select payout_id from host_ledger where idempotency_key = 'later-1'")).payout_id).toBeNull();
    expect(await one("select note, paid_by from host_payouts where reference = 'TRX-9'")).toEqual({ note: null, paid_by: admin });
  });

  it('refuses an entry whose sign does not match its kind, even written directly', async () => {
    for (const [kind, amount] of [['earning', -1], ['deposit_award', -1], ['penalty', 1], ['adjustment', 0]] as const) {
      await expect(
        db.query('insert into host_ledger (host_id, kind, amount_sen, idempotency_key) values ($1, $2, $3, $4)', [hostA, kind, amount, `sign-${kind}`]),
      ).rejects.toThrow(/check constraint/);
    }
  });

  it('catches up on returned bookings of community hosts whose earning was never recorded', async () => {
    const missed = await returned(60);
    expect((await one('select public.record_missed_host_earnings(20) as n')).n).toBe(1);
    expect(await one('select kind, amount_sen from host_ledger where booking_id = $1', [missed])).toEqual({ kind: 'earning', amount_sen: 21600 });
    // Nothing left to catch up on, and the business booking is never taken.
    expect((await one('select public.record_missed_host_earnings(20) as n')).n).toBe(0);
  });

  it('catches up on the other bookings when one of them fails, leaves a trace of it once a day, and tries it again', async () => {
    // Earlier bookings are caught up first, so the counts below are this test's own.
    await db.query('select public.record_missed_host_earnings(1000)');
    const failing = await returned(64);
    const fine = await returned(67);
    // A stand-in failure for this one booking: its earning cannot be written.
    await db.exec(`
      create function public.test_refuse_earning() returns trigger language plpgsql as $$
      begin
        if new.booking_id = '${failing}' then raise exception 'TEST_REFUSED'; end if;
        return new;
      end $$;
      create trigger test_refuse_earning before insert on public.host_ledger for each row execute function public.test_refuse_earning();
    `);
    const traces = async () =>
      (await db.query<{ actor_role: string; entity_id: string; metadata: unknown }>(
        "select actor_role, entity_id, metadata from audit_log where action = 'host_earning.catch_up_failed' and booking_id = $1",
        [failing],
      )).rows;
    try {
      // The failing booking comes first (oldest change) and is skipped, leaving a trace; the other is not held up.
      await db.query("update bookings set updated_at = now() - interval '1 day' where id = $1", [failing]);
      expect((await one('select public.record_missed_host_earnings(1) as n')).n).toBe(0);
      expect(await traces()).toEqual([{ actor_role: 'system', entity_id: failing, metadata: { sqlstate: 'P0001' } }]);
      // Having failed today, it now comes last: a batch of one takes the other booking instead.
      expect((await one('select public.record_missed_host_earnings(1) as n')).n).toBe(1);
      expect((await one('select count(*)::int as n from host_ledger where booking_id = $1', [fine])).n).toBe(1);
      expect((await one('select count(*)::int as n from host_ledger where booking_id = $1', [failing])).n).toBe(0);
      // Failing again the same day leaves no second trace.
      expect((await one('select public.record_missed_host_earnings(20) as n')).n).toBe(0);
      expect(await traces()).toHaveLength(1);
    } finally {
      await db.exec('drop trigger test_refuse_earning on public.host_ledger; drop function public.test_refuse_earning();');
    }
    expect((await one('select public.record_missed_host_earnings(20) as n')).n).toBe(1);
    expect((await one('select count(*)::int as n from host_ledger where booking_id = $1', [failing])).n).toBe(1);
  });

  it('keeps the earnings it caught up when the trace of a failing booking cannot be written', async () => {
    await db.query('select public.record_missed_host_earnings(1000)');
    const failing = await returned(70);
    const fine = await returned(73);
    // The failing booking's earning cannot be written, and neither can its trace in the audit log.
    await db.exec(`
      create function public.test_refuse_earning() returns trigger language plpgsql as $$
      begin
        if new.booking_id = '${failing}' then raise exception 'TEST_REFUSED'; end if;
        return new;
      end $$;
      create trigger test_refuse_earning before insert on public.host_ledger for each row execute function public.test_refuse_earning();
      create function public.test_refuse_trace() returns trigger language plpgsql as $$
      begin
        if new.action = 'host_earning.catch_up_failed' then raise exception 'TEST_TRACE_REFUSED'; end if;
        return new;
      end $$;
      create trigger test_refuse_trace before insert on public.audit_log for each row execute function public.test_refuse_trace();
    `);
    try {
      // The other booking comes first, so a failure that undid the batch would undo its earning too.
      await db.query("update bookings set updated_at = now() - interval '2 days' where id = $1", [fine]);
      await db.query("update bookings set updated_at = now() - interval '1 day' where id = $1", [failing]);
      expect((await one('select public.record_missed_host_earnings(20) as n')).n).toBe(1);
      expect((await one('select count(*)::int as n from host_ledger where booking_id = $1', [fine])).n).toBe(1);
      expect((await one('select count(*)::int as n from host_ledger where booking_id = $1', [failing])).n).toBe(0);
      expect((await one("select count(*)::int as n from audit_log where action = 'host_earning.catch_up_failed' and booking_id = $1", [failing])).n).toBe(0);
    } finally {
      await db.exec(`
        drop trigger test_refuse_trace on public.audit_log; drop function public.test_refuse_trace();
        drop trigger test_refuse_earning on public.host_ledger; drop function public.test_refuse_earning();
      `);
    }
    expect((await one('select public.record_missed_host_earnings(20) as n')).n).toBe(1);
  });

  it('keeps the ledger functions to the server', async () => {
    for (const fn of [
      'public.record_host_earning(uuid)',
      'public.record_missed_host_earnings(int)',
      'public.record_host_ledger_entry(uuid, uuid, text, int, text, text, uuid)',
      'public.host_balance(uuid)',
      'public.record_host_payout(uuid, text, text, uuid, int)',
    ]) {
      const p = await one(
        `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed,
                has_function_privilege('service_role', $1, 'execute') as service`,
        [fn],
      );
      expect(p, fn).toEqual({ anon: false, authed: false, service: true });
    }
  });

  it('refuses a payout whose amount changed since the admin saw it, and records nothing', async () => {
    const userC = await createUser(db, 'ledger-c@example.test');
    const hostC = await createHost(db, userC);
    const carC = (
      await one<{ id: string }>(
        `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
         values ($1, $2, 'C-LISTED', 'REG C-LISTED', 'listed', 12000, 20000) returning id`,
        [serena, hostC],
      )
    ).id;
    const first = await returned(70, carC);
    const second = await returned(73, carC);
    await db.query('select public.record_host_earning($1)', [first]);
    // The admin sees and transfers 21600; meanwhile a second return adds another 21600.
    await db.query('select public.record_host_earning($1)', [second]);
    await expect(db.query("select public.record_host_payout($1, 'TRX-20', '', $2, 21600)", [hostC, admin])).rejects.toThrow(/AMOUNT_CHANGED/);
    expect((await db.query('select 1 from host_payouts where host_id = $1', [hostC])).rows).toHaveLength(0);
    expect((await db.query('select 1 from host_ledger where host_id = $1 and payout_id is not null', [hostC])).rows).toHaveLength(0);
    expect((await one('select public.host_balance($1) as b', [hostC])).b).toBe(43200);
    // With the amount owed now, it goes through.
    const p = (await one<{ r: { amount_sen: number; entries: number } }>("select public.record_host_payout($1, 'TRX-21', '', $2, 43200) as r", [hostC, admin])).r;
    expect(p).toMatchObject({ amount_sen: 43200, entries: 2 });
    expect((await one('select public.host_balance($1) as b', [hostC])).b).toBe(0);
  });

  it('lists as payable, on the database clock, exactly what host_balance counts and a payout takes', async () => {
    const userD = await createUser(db, 'ledger-d@example.test');
    const hostD = await createHost(db, userD);
    const carD = (
      await one<{ id: string }>(
        `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
         values ($1, $2, 'D-LISTED', 'REG D-LISTED', 'listed', 12000, 20000) returning id`,
        [serena, hostD],
      )
    ).id;
    const booking = await returned(76, carD);
    await db.query('select public.record_host_earning($1)', [booking]);
    await db.query(
      "insert into host_ledger (host_id, kind, amount_sen, payable_at, note, idempotency_key) values ($1, 'adjustment', 500, now() + interval '1 hour', 'later', 'payable-later')",
      [hostD],
    );
    await db.query("insert into host_ledger (host_id, kind, amount_sen, note, idempotency_key) values ($1, 'penalty', -1000, 'Late', 'payable-penalty')", [hostD]);
    const listed = await db.query<{ kind: string; amount_sen: number; booking_reference: string | null }>(
      'select kind, amount_sen, booking_reference from public.payable_host_entries() where host_id = $1 order by kind',
      [hostD],
    );
    const reference = (await one<{ reference: string }>('select reference from bookings where id = $1', [booking])).reference;
    expect(listed.rows).toEqual([
      { kind: 'earning', amount_sen: 21600, booking_reference: reference },
      { kind: 'penalty', amount_sen: -1000, booking_reference: null },
    ]);
    expect((await one('select public.host_balance($1) as b', [hostD])).b).toBe(20600);
    await db.query("select public.record_host_payout($1, 'TRX-30', '', $2, 20600)", [hostD, admin]);
    expect((await db.query('select 1 from public.payable_host_entries() where host_id = $1', [hostD])).rows).toEqual([]);
    const p = await one(
      `select has_function_privilege('anon', 'public.payable_host_entries()', 'execute') as anon,
              has_function_privilege('authenticated', 'public.payable_host_entries()', 'execute') as authed,
              has_function_privilege('service_role', 'public.payable_host_entries()', 'execute') as service`,
    );
    expect(p).toEqual({ anon: false, authed: false, service: true });
  });

  it("carries a refund adjustment made after the earning was paid out to the host's next payout", async () => {
    const userE = await createUser(db, 'ledger-e@example.test');
    const hostE = await createHost(db, userE);
    const carE = (
      await one<{ id: string }>(
        `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
         values ($1, $2, 'E-LISTED', 'REG E-LISTED', 'listed', 12000, 20000) returning id`,
        [serena, hostE],
      )
    ).id;
    const first = await returned(80, carE);
    await db.query('select public.record_host_earning($1)', [first]);
    await db.query("select public.record_host_payout($1, 'TRX-40', '', $2, 21600)", [hostE, admin]);
    // RM100 of the rental is refunded afterwards: the refund less 10% commission comes off, as an open entry.
    expect((await one("select public.record_host_ledger_entry($1, $2, 'adjustment', -9000, 'Rental refunded', 'refund-adjust:post-payout', $3) as r", [hostE, first, admin])).r).toBe('recorded');
    // The paid payout is untouched; the host now owes the platform until it is earned back, and nothing can be paid.
    expect(await one("select amount_sen from host_payouts where reference = 'TRX-40'")).toEqual({ amount_sen: 21600 });
    expect((await one('select public.host_balance($1) as b', [hostE])).b).toBe(-9000);
    expect((await db.query('select 1 from public.payable_host_entries() where host_id = $1', [hostE])).rows).toHaveLength(1);
    await expect(db.query("select public.record_host_payout($1, 'TRX-41', '', $2)", [hostE, admin])).rejects.toThrow(/NOTHING_TO_PAY/);
    // The next earning pays out net of it, and the adjustment is stamped with that payout.
    const second = await returned(83, carE);
    await db.query('select public.record_host_earning($1)', [second]);
    const p = (await one<{ r: { amount_sen: number; entries: number; payout_id: string } }>("select public.record_host_payout($1, 'TRX-42', '', $2, 12600) as r", [hostE, admin])).r;
    expect(p).toMatchObject({ amount_sen: 12600, entries: 2 });
    expect(await one("select payout_id from host_ledger where idempotency_key = 'refund-adjust:post-payout'")).toEqual({ payout_id: p.payout_id });
  });

  it('leaves no four-argument payout function behind', async () => {
    const { rows } = await db.query<{ args: string }>(
      "select pg_get_function_identity_arguments(p.oid) as args from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'record_host_payout'",
    );
    expect(rows).toEqual([{ args: 'p_host_id uuid, p_reference text, p_note text, p_actor uuid, p_expected_sen integer' }]);
  });

  it('shows the host the commission and their earnings on host_bookings', async () => {
    const r = await asUser(db, userA, () => db.query('select rental_total_sen, commission_sen, host_earnings_sen from host_bookings where id = $1', [returnedBooking]));
    expect(r.rows).toEqual([{ rental_total_sen: 24000, commission_sen: 2400, host_earnings_sen: 21600 }]);
  });
});

describe('fees backfill', () => {
  it('gives every existing booking its rental as the total and as the host\'s earnings, and nothing else', async () => {
    const BEFORE = '20261204000100';
    const old = await createTestDb({ before: BEFORE });
    const model = (await old.query<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).rows[0].id;
    const vehicle = (await old.query<{ id: string }>('select id from vehicles where model_id = $1', [model])).rows[0].id;
    const { rows } = await old.query<{ id: string }>(
      `insert into bookings (reference, customer_name, customer_email, customer_phone, model_id, vehicle_id,
         starts_at, ends_at, status, payment_status, days, daily_rate_sen, rental_total_sen, deposit_sen)
       values ('BCR-OLD001', 'Aina Test', 'aina@example.test', '0123456789', $1, $2, $3, $4, 'confirmed', 'paid', 2, 35000, 70000, 50000)
       returning id`,
      [model, vehicle, at(3), at(5)],
    );

    await applyMigrations(old, { from: BEFORE });

    const b = (
      await old.query(
        `select total_sen, host_earnings_sen, service_fee_sen, commission_sen, deposit_online,
                service_fee_pct::float8 as service_fee_pct, commission_pct::float8 as commission_pct
         from bookings where id = $1`,
        [rows[0].id],
      )
    ).rows[0];
    expect(b).toEqual({
      total_sen: 70000, host_earnings_sen: 70000, service_fee_sen: 0, commission_sen: 0, deposit_online: false,
      service_fee_pct: 0, commission_pct: 0,
    });
    await old.close();
  });
});
