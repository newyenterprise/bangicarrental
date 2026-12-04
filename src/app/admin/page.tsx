import Link from 'next/link';
import { BookingLink, Empty, PageTitle, Section } from '@/components/admin/ui';
import { HOST_STATUS, LISTING_STATUS, PAYMENT_STATUS, REFUND_PURPOSE, REQUEST_KIND } from '@/lib/admin/labels';
import { requireAdmin } from '@/lib/auth';
import { platformIncomeThisMonth } from '@/lib/admin/income';
import { computeBookingState } from '@/lib/booking-state';
import { readHoldReasons } from '@/lib/deposit';
import { listDriversForBookings } from '@/lib/drivers';
import { bookingConcerns, type BookingConcern } from '@/lib/host/concerns';
import { listPayable } from '@/lib/host/ledger';
import { flaggedHosts, hostCancellationWindowStart } from '@/lib/host/rules';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { getLaunchStatus, getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDate, formatDateTime, formatTime, klDateKey, klDayStart } from '@/lib/time';
import type { Agreement, Booking, DocumentRow, Host, Vehicle } from '@/lib/types';

type Joined<T> = T | T[] | null;
const one = <T,>(value: Joined<T>): T | null => (Array.isArray(value) ? (value[0] ?? null) : value);
type Ref = { id: string; reference: string; customer_name: string };
/** A cancellation counts as stuck once it has been unsettled this long (the scheduled task retries every minute). */
const UNSETTLED_AFTER_MS = 10 * 60_000;

export default async function AdminTodayPage() {
  await requireAdmin('/admin');
  const locale = await getLocale();
  const L = pick(locale);
  const db = createServiceClient();
  const [launch, settings] = await Promise.all([getLaunchStatus(), getSettings()]);

  const today = klDateKey(new Date());
  const dayStart = klDayStart(today);
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const range = { from: dayStart.toISOString(), to: dayEnd.toISOString() };

  const [pickups, returns, awaiting, unsigned, attention, refundIssues, requests, failedEmails, applications, listings, upcoming, payable, income, heldDeposits, unsettled, hostCancellations] = await Promise.all([
    db.from('bookings').select('*').eq('status', 'confirmed').eq('rental_status', 'not_started').gte('starts_at', range.from).lt('starts_at', range.to).order('starts_at'),
    db.from('bookings').select('*').eq('status', 'confirmed').neq('rental_status', 'returned').gte('ends_at', range.from).lt('ends_at', range.to).order('ends_at'),
    db.from('drivers').select('id, full_name, submitted_at').eq('status', 'submitted').order('submitted_at'),
    db.from('agreements').select('id, version, created_at, bookings!inner(id, reference, customer_name, starts_at, status)').eq('status', 'pending_signature').eq('bookings.status', 'confirmed').order('created_at'),
    db.from('bookings').select('id, reference, customer_name, payment_status, total_sen').in('payment_status', ['needs_attention', 'processing']).order('updated_at', { ascending: false }),
    db.from('refunds').select('id, amount_sen, status, purpose, bookings!inner(id, reference, customer_name), payments!inner(provider)').in('status', ['failed', 'pending']).order('created_at', { ascending: false }),
    db.from('booking_requests').select('id, kind, created_at, bookings!inner(id, reference, customer_name)').eq('status', 'pending').order('created_at'),
    db.from('email_outbox').select('id', { count: 'exact', head: true }).eq('status', 'failed'),
    // A person who only uploaded a document has not applied yet: the application counts once the terms are accepted.
    db.from('hosts').select('id, display_name, legal_name, postcode, terms_accepted_at').eq('status', 'applied').eq('is_business', false).not('terms_accepted_at', 'is', null).order('terms_accepted_at'),
    db.from('vehicles').select('id, registration_no, updated_at, vehicle_models(name), hosts(display_name, legal_name, is_business)').eq('listing_status', 'pending_review').order('updated_at'),
    // Bookings the car cannot be handed over for, or where the host said it could not be: judged below.
    db
      .from('bookings')
      .select('id, reference, customer_name, starts_at, status, rental_status, handover_refused_at, vehicles(listing_status, registration_no, road_tax_expiry, insurance_expiry, vehicle_models(name)), hosts(status, display_name, legal_name)')
      .eq('rental_status', 'not_started')
      .or('status.eq.confirmed,and(handover_refused_at.not.is.null,status.neq.cancelled)')
      .order('starts_at'),
    // Hosts owed money now (the payouts queue) and what the platform earned on rentals returned this month.
    // A failure here leaves a message in its own section instead of taking the whole page down.
    listPayable().catch(() => null),
    platformIncomeThisMonth().catch(() => null),
    // Online deposits held back: a problem at the return, the admin's hold, or an automatic refund that failed for good.
    db.from('bookings').select('id, reference, customer_name, deposit_sen').eq('deposit_online', true).eq('deposit_status', 'collected').eq('deposit_hold', true).order('updated_at'),
    // Cancelled bookings whose money has not been settled, after the scheduled task has had its chance to finish it.
    db
      .from('bookings')
      .select('id, reference, customer_name, cancelled_at')
      .eq('status', 'cancelled')
      .not('cancellation_outcome', 'is', null)
      .is('cancellation_settled_at', null)
      .lt('cancelled_at', new Date(new Date().getTime() - UNSETTLED_AFTER_MS).toISOString())
      .order('cancelled_at'),
    // Hosts' own cancellations within the window of the settings: a host with enough of them is flagged below.
    db
      .from('bookings')
      .select('host_id, cancelled_at')
      .eq('cancelled_by', 'host')
      .gt('cancelled_at', hostCancellationWindowStart(new Date(), settings.host_cancel_flag_days).toISOString()),
  ]);

  // Ready-for-pickup needs drivers, documents and the current agreement for today's bookings.
  const todays = [...((pickups.data ?? []) as Booking[]), ...((returns.data ?? []) as Booking[])];
  const ids = [...new Set(todays.map((b) => b.id))];
  const [driversByBooking, agreementRows] = await Promise.all([
    listDriversForBookings(ids),
    ids.length ? db.from('agreements').select('*').in('booking_id', ids).in('status', ['pending_signature', 'signed']) : Promise.resolve({ data: [] }),
  ]);
  const driverIds = [...new Set([...driversByBooking.values()].flat().map((d) => d.id))];
  const { data: documentRows } = driverIds.length ? await db.from('documents').select('*').in('driver_id', driverIds).eq('status', 'active') : { data: [] };
  const ready = (booking: Booking) =>
    computeBookingState({
      booking,
      drivers: driversByBooking.get(booking.id) ?? [],
      documents: (documentRows ?? []) as DocumentRow[],
      agreement: ((agreementRows.data ?? []) as Agreement[]).find((a) => a.booking_id === booking.id) ?? null,
    }).readyForPickup;

  type UpcomingRow = Pick<Booking, 'id' | 'reference' | 'customer_name' | 'starts_at' | 'status' | 'rental_status' | 'handover_refused_at'> & {
    vehicles: Joined<Pick<Vehicle, 'listing_status' | 'registration_no' | 'road_tax_expiry' | 'insurance_expiry'> & { vehicle_models: Joined<{ name: string }> }>;
    hosts: Joined<Pick<Host, 'status' | 'display_name' | 'legal_name'>>;
  };
  const concerning = ((upcoming.data ?? []) as unknown as UpcomingRow[]).flatMap((row) => {
    const vehicle = one(row.vehicles);
    const host = one(row.hosts);
    if (!vehicle || !host) return [];
    const concerns = bookingConcerns({ booking: row, vehicle, host, todayKey: today });
    return concerns.length ? [{ row, vehicle, host, concerns }] : [];
  });
  const concernLabel = (concern: BookingConcern) => {
    switch (concern.kind) {
      case 'listing':
        return `${L('Kereta', 'Car')}: ${L(...LISTING_STATUS[concern.status])}`;
      case 'paper':
        return concern.paper === 'insurance' ? L('Insurans tamat', 'Insurance expired') : L('Cukai jalan tamat', 'Road tax expired');
      case 'host':
        return `${L('Hos', 'Host')}: ${L(...HOST_STATUS[concern.status])}`;
      case 'refused':
        return L('Tidak dapat diserahkan', 'Could not hand over');
    }
  };
  const carLabel = (vehicle: { registration_no: string; vehicle_models?: Joined<{ name: string }> }) =>
    [one(vehicle.vehicle_models ?? null)?.name, vehicle.registration_no].filter(Boolean).join(' · ') || '-';

  // A pending refund of a Billplz or cash payment waits for the admin's bank transfer (the refund queue); any
  // other pending refund is a card refund Stripe is still processing.
  type RefundRow = { id: string; amount_sen: number; status: string; purpose: string; bookings: Joined<Ref>; payments: Joined<{ provider: string }> };
  const refundRows = (refundIssues.data ?? []) as unknown as RefundRow[];
  const waitingTransfer = refundRows.filter((r) => r.status === 'pending' && one(r.payments)?.provider !== 'stripe');
  const refundProblems = refundRows.filter((r) => !waitingTransfer.includes(r));

  type HeldRow = Ref & { deposit_sen: number };
  const held = (heldDeposits.data ?? []) as HeldRow[];
  // Why each is held is in its audit entry only (the renter reads the booking); a failed read only loses the tags.
  const holdReasons = held.length ? await readHoldReasons(held.map((b) => b.id)).catch(() => null) : null;
  const releaseFailed = held.filter((b) => holdReasons?.get(b.id)?.releaseFailed);

  // Hosts who cancelled as often as the settings say within their window, with their names.
  const flagged = flaggedHosts((hostCancellations.data ?? []) as { host_id: string; cancelled_at: string }[], new Date(), settings.host_cancel_flag_count, settings.host_cancel_flag_days);
  const { data: flaggedHostRows } = flagged.length
    ? await db.from('hosts').select('id, display_name, legal_name').in('id', flagged.map((f) => f.hostId))
    : { data: [] };
  const hostName = (id: string) => {
    const row = ((flaggedHostRows ?? []) as Pick<Host, 'id' | 'display_name' | 'legal_name'>[]).find((h) => h.id === id);
    return row?.display_name || row?.legal_name || L('(tiada nama)', '(no name)');
  };

  const modeLabel = launch.paymentMode === 'live' ? 'LIVE' : launch.paymentMode === 'test' ? L('UJIAN', 'TEST') : L('Belum ditetapkan', 'Not configured');
  const failedCount = failedEmails.count ?? 0;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={L('Hari ini', 'Today')}>
        <span className="text-sm text-muted">{formatDate(new Date(), locale)}</span>
      </PageTitle>

      {(!launch.complete || launch.paymentMode !== 'live' || !settings.live_payments_enabled) && (
        <Section id="launch" title={L('Persediaan pelancaran', 'Launch readiness')}>
          <dl>
            <div className="row-line">
              <dt>{L('Mod bayaran', 'Payment mode')}</dt>
              <dd><span className={launch.paymentMode === 'live' ? 'tag tag-live' : 'tag tag-warn'}>{modeLabel}</span></dd>
            </div>
            <div className="row-line">
              <dt>{L('Bayaran sebenar', 'Live payments')}</dt>
              <dd>
                <span className={settings.live_payments_enabled ? 'tag tag-live' : 'tag'}>{settings.live_payments_enabled ? L('Dihidupkan', 'Enabled') : L('Dimatikan', 'Disabled')}</span>
              </dd>
            </div>
            <div className="row-line">
              <dt>{L('Tempahan awam', 'Public bookings')}</dt>
              <dd><span className={launch.bookingsOpen ? 'tag tag-live' : 'tag tag-danger'}>{launch.bookingsOpen ? L('Dibuka', 'Open') : L('Ditutup', 'Closed')}</span></dd>
            </div>
          </dl>
          {!launch.complete && (
            <>
              <p className="mt-3 text-sm font-semibold">{L('Perkara yang perlu dilengkapkan sebelum bayaran sebenar:', 'To complete before taking real payments:')}</p>
              <ul className="mt-1">
                {launch.items.map((item) => (
                  <li key={item.key}>
                    <Link href={item.href} className="flex min-h-11 items-center gap-3 border-b border-line-soft py-2 last:border-b-0">
                      <span className={item.done ? 'tag tag-live' : 'tag tag-warn'} aria-hidden>{item.done ? '✓' : '•'}</span>
                      <span className={item.done ? 'text-muted line-through' : 'font-semibold'}>{L(item.ms, item.en)}</span>
                      <span className="sr-only">{item.done ? L('selesai', 'done') : L('belum', 'to do')}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
          {launch.complete && !settings.live_payments_enabled && (
            <p className="notice mt-3 text-sm">
              {L('Senarai semak lengkap. Hidupkan bayaran sebenar di Tetapan apabila kunci bayaran live dipasang.', 'Checklist complete. Enable live payments in Settings once live payment keys are installed.')}{' '}
              <Link href="/admin/settings#live" className="underline">{L('Buka Tetapan', 'Open Settings')}</Link>
            </p>
          )}
        </Section>
      )}

      {!launch.communityReady && (
        <Section id="community" title={L('Sebelum membuka tempahan komuniti', 'Before opening community bookings')}>
          <ul>
            {launch.communityItems.map((item) => (
              <li key={item.key}>
                <Link href={item.href} className="flex min-h-11 items-center gap-3 border-b border-line-soft py-2 last:border-b-0">
                  <span className={item.done ? 'tag tag-live' : 'tag tag-warn'} aria-hidden>{item.done ? '✓' : '•'}</span>
                  <span className={item.done ? 'text-muted line-through' : 'font-semibold'}>{L(item.ms, item.en)}</span>
                  <span className="sr-only">{item.done ? L('selesai', 'done') : L('belum', 'to do')}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section id="pickups" title={`${L('Ambil hari ini', 'Pickups today')} (${pickups.data?.length ?? 0})`}>
        {(pickups.data ?? []).length === 0 && <Empty>{L('Tiada kereta diambil hari ini.', 'No pickups today.')}</Empty>}
        {((pickups.data ?? []) as Booking[]).map((b) => {
          const isReady = ready(b);
          return (
            <BookingLink
              key={b.id}
              href={`/admin/bookings/${b.id}#handover`}
              title={`${formatTime(b.starts_at, locale)} · ${b.customer_name}`}
              meta={`${b.reference}${b.deposit_status === 'due' ? ` · ${L('deposit perlu dikutip', 'deposit to collect')} ${formatRM(b.deposit_sen)}` : ''}`}
              tags={<span className={isReady ? 'tag tag-live' : 'tag tag-danger'}>{isReady ? L('Sedia', 'Ready') : L('Belum sedia', 'Not ready')}</span>}
            />
          );
        })}
      </Section>

      <Section id="returns" title={`${L('Pulang hari ini', 'Returns today')} (${returns.data?.length ?? 0})`}>
        {(returns.data ?? []).length === 0 && <Empty>{L('Tiada pemulangan hari ini.', 'No returns today.')}</Empty>}
        {((returns.data ?? []) as Booking[]).map((b) => (
          <BookingLink
            key={b.id}
            href={`/admin/bookings/${b.id}#handover`}
            title={`${formatTime(b.ends_at, locale)} · ${b.customer_name}`}
            meta={b.reference}
            tags={<span className={b.rental_status === 'picked_up' ? 'tag tag-warn' : 'tag'}>{b.rental_status === 'picked_up' ? L('Sedang disewa', 'On rental') : L('Belum diambil', 'Not picked up')}</span>}
          />
        ))}
      </Section>

      <Section id="review" title={`${L('Dokumen menunggu semakan', 'Documents awaiting review')} (${awaiting.data?.length ?? 0})`}>
        {(awaiting.data ?? []).length === 0 && <Empty>{L('Tiada dokumen menunggu.', 'Nothing waiting for review.')}</Empty>}
        {(awaiting.data ?? []).map((row) => (
          <BookingLink
            key={row.id}
            href={`/admin/review/${row.id}`}
            title={row.full_name || L('(tiada nama)', '(no name)')}
            meta={row.submitted_at ? `${L('Dihantar', 'Submitted')} ${formatDateTime(row.submitted_at, locale)}` : '-'}
            tags={<span className="tag tag-warn">{L('Semak', 'Review')}</span>}
          />
        ))}
      </Section>

      <Section id="unsigned" title={`${L('Perjanjian belum ditandatangani', 'Unsigned agreements')} (${unsigned.data?.length ?? 0})`}>
        {(unsigned.data ?? []).length === 0 && <Empty>{L('Tiada perjanjian tertunggak.', 'No agreements outstanding.')}</Empty>}
        {(unsigned.data ?? []).map((row) => {
          const booking = one(row.bookings as Joined<Ref & { starts_at: string }>);
          return booking ? (
            <BookingLink key={row.id} href={`/admin/bookings/${booking.id}#agreement`} title={booking.customer_name} meta={`${booking.reference} · ${L('ambil', 'pickup')} ${formatDateTime(booking.starts_at, locale)}`} tags={<span className="tag tag-warn">v{row.version}</span>} />
          ) : null;
        })}
      </Section>

      <Section id="applications" title={`${L('Permohonan hos menunggu', 'Host applications waiting')} (${applications.data?.length ?? 0})`} aside={<Link href="/admin/hosts" className="text-sm underline">{L('Semua hos', 'All hosts')}</Link>}>
        {(applications.data ?? []).length === 0 && <Empty>{L('Tiada permohonan menunggu.', 'No applications waiting.')}</Empty>}
        {((applications.data ?? []) as Pick<Host, 'id' | 'display_name' | 'legal_name' | 'postcode' | 'terms_accepted_at'>[]).map((host) => (
          <BookingLink
            key={host.id}
            href={`/admin/hosts/${host.id}`}
            title={host.display_name || host.legal_name || L('(tiada nama)', '(no name)')}
            meta={`${host.postcode || '-'}${host.terms_accepted_at ? ` · ${L('Dihantar', 'Sent')} ${formatDateTime(host.terms_accepted_at, locale)}` : ''}`}
            tags={<span className="tag tag-warn">{L('Semak', 'Review')}</span>}
          />
        ))}
      </Section>

      <Section id="listings" title={`${L('Kereta menunggu semakan', 'Listings waiting')} (${listings.data?.length ?? 0})`} aside={<Link href="/admin/listings" className="text-sm underline">{L('Semua kereta', 'All listings')}</Link>}>
        {(listings.data ?? []).length === 0 && <Empty>{L('Tiada kereta menunggu semakan.', 'No cars waiting for review.')}</Empty>}
        {(listings.data ?? []).map((row) => {
          const host = one(row.hosts as Joined<Pick<Host, 'display_name' | 'legal_name' | 'is_business'>>);
          return (
            <BookingLink
              key={row.id}
              href={`/admin/listings/${row.id}`}
              title={carLabel({ registration_no: row.registration_no, vehicle_models: row.vehicle_models as Joined<{ name: string }> })}
              meta={`${host?.is_business ? L('Perniagaan', 'The business') : host?.display_name || host?.legal_name || '-'} · ${formatDateTime(row.updated_at, locale)}`}
              tags={<span className="tag tag-warn">{L('Semak', 'Review')}</span>}
            />
          );
        })}
      </Section>

      <Section id="car-problems" title={`${L('Tempahan akan datang dengan masalah kereta atau hos', 'Upcoming bookings with a car or host problem')} (${concerning.length})`}>
        <p className="field-hint mb-2">
          {L(
            'Kereta dijeda, digantung, dokumennya tamat atau hosnya digantung; atau hos merekodkan kereta tidak dapat diserahkan.',
            'The car is paused or suspended, its papers expired, or its host suspended; or the host recorded that the car could not be handed over.',
          )}
        </p>
        {concerning.length === 0 && <Empty>{L('Tiada tempahan terjejas.', 'No bookings affected.')}</Empty>}
        {concerning.map(({ row, vehicle, concerns }) => (
          <BookingLink
            key={row.id}
            href={`/admin/bookings/${row.id}`}
            title={`${row.customer_name} · ${carLabel(vehicle)}`}
            meta={`${row.reference} · ${L('ambil', 'pickup')} ${formatDateTime(row.starts_at, locale)}`}
            tags={concerns.map((concern, index) => (
              <span key={index} className="tag tag-danger">{concernLabel(concern)}</span>
            ))}
          />
        ))}
      </Section>

      <Section
        id="refunds"
        title={`${L('Bayaran balik menunggu pindahan bank', 'Refunds waiting for a bank transfer')} (${waitingTransfer.length})`}
        aside={<Link href="/admin/refunds" className="text-sm underline">{L('Buka senarai', 'Open the queue')}</Link>}
      >
        {waitingTransfer.length === 0 && <Empty>{L('Tiada bayaran balik menunggu.', 'No refunds waiting.')}</Empty>}
        {waitingTransfer.map((row) => {
          const booking = one(row.bookings);
          return booking ? (
            <BookingLink
              key={row.id}
              href={`/admin/refunds#refund-${row.id}`}
              title={booking.customer_name}
              meta={`${booking.reference} · ${formatRM(row.amount_sen)} · ${L(...(REFUND_PURPOSE[row.purpose] ?? REFUND_PURPOSE.rental))}`}
              tags={<span className="tag tag-warn">{L('Menunggu pindahan bank', 'Waiting for transfer')}</span>}
            />
          ) : null;
        })}
      </Section>

      <Section id="held-deposits" title={`${L('Deposit ditahan', 'Deposits held back')} (${held.length})`}>
        {releaseFailed.length > 0 && (
          <p className="notice notice-danger mb-2 text-sm font-semibold" data-testid="deposit-release-failed">
            {L(
              `${releaseFailed.length} deposit tidak dapat dipulangkan secara automatik. Buka tempahan untuk memulangkannya.`,
              `${releaseFailed.length} deposit(s) could not be returned automatically. Open the booking to return it.`,
            )}
          </p>
        )}
        {held.length === 0 && <Empty>{L('Tiada deposit ditahan.', 'No deposits held back.')}</Empty>}
        {held.map((b) => {
          const failed = !!holdReasons?.get(b.id)?.releaseFailed;
          return (
            <BookingLink
              key={b.id}
              href={`/admin/bookings/${b.id}#deposit`}
              title={b.customer_name}
              meta={`${b.reference} · ${formatRM(b.deposit_sen)}`}
              tags={
                failed ? (
                  <span className="tag tag-danger">{L('Bayaran balik automatik gagal', 'Automatic refund failed')}</span>
                ) : (
                  <span className="tag tag-warn">{L('Ditahan', 'Held back')}</span>
                )
              }
            />
          );
        })}
      </Section>

      <Section
        id="payouts"
        title={`${L('Hos menunggu bayaran', 'Hosts waiting to be paid')} (${payable ? payable.length : '-'})`}
        aside={<Link href="/admin/payouts" className="text-sm underline">{L('Buka bayaran hos', 'Open payouts')}</Link>}
      >
        {!payable ? (
          <Empty>{L('Tidak dapat memuatkan senarai bayaran hos. Cuba muat semula.', 'Could not load what hosts are owed. Try reloading.')}</Empty>
        ) : payable.length === 0 ? (
          <Empty>{L('Tiada hos yang perlu dibayar.', 'No host is owed anything.')}</Empty>
        ) : (
          <p className="text-sm">
            {L('Jumlah terhutang', 'Total owed')}: <strong>{formatRM(payable.reduce((sum, p) => sum + p.balanceSen, 0))}</strong>
          </p>
        )}
      </Section>

      <Section id="income" title={L('Pendapatan platform bulan ini', 'Platform income this month')}>
        {income ? (
          <>
            <p className="text-2xl font-bold" data-testid="platform-income">{formatRM(income.incomeSen)}</p>
            <p className="field-hint mt-1">
              {L(
                `Yuran perkhidmatan dan komisen bagi ${income.bookings} sewaan yang dipulangkan bulan ini (waktu Kuala Lumpur).`,
                `Service fee and commission on the ${income.bookings} rental(s) returned this month (Kuala Lumpur time).`,
              )}
            </p>
          </>
        ) : (
          <Empty>{L('Tidak dapat memuatkan pendapatan. Cuba muat semula.', 'Could not load the income. Try reloading.')}</Empty>
        )}
      </Section>

      <Section id="unsettled-cancellations" title={`${L('Pembatalan belum selesai', 'Cancellations not settled')} (${unsettled.error ? '?' : (unsettled.data?.length ?? 0)})`}>
        {/* A failed read is never taken for "all settled". */}
        {unsettled.error ? (
          <p role="alert" className="notice notice-danger text-sm" data-testid="unsettled-cancellations-error">
            {L('Pembatalan yang belum selesai tidak dapat dimuatkan. Cuba muat semula.', 'The cancellations not settled could not be loaded. Try reloading.')}
          </p>
        ) : (
          (unsettled.data ?? []).length === 0 && <Empty>{L('Semua pembatalan telah diselesaikan.', 'Every cancellation is settled.')}</Empty>
        )}
        {((unsettled.data ?? []) as (Ref & { cancelled_at: string | null })[]).map((b) => (
          <BookingLink
            key={b.id}
            href={`/admin/bookings/${b.id}#payment`}
            title={b.customer_name}
            meta={`${b.reference}${b.cancelled_at ? ` · ${L('dibatalkan', 'cancelled')} ${formatDateTime(b.cancelled_at, locale)}` : ''}`}
            tags={<span className="tag tag-danger">{L('Wang belum diselesaikan', 'Money not settled')}</span>}
          />
        ))}
      </Section>

      <Section id="flagged-hosts" title={`${L('Hos yang kerap membatalkan', 'Hosts cancelling often')} (${flagged.length})`}>
        <p className="mb-1 text-sm text-muted">
          {L(
            `Hos yang membatalkan ${settings.host_cancel_flag_count} tempahan atau lebih dalam ${settings.host_cancel_flag_days} hari.`,
            `Hosts who cancelled ${settings.host_cancel_flag_count} or more bookings within ${settings.host_cancel_flag_days} days.`,
          )}
        </p>
        {flagged.length === 0 && <Empty>{L('Tiada hos ditandakan.', 'No host is flagged.')}</Empty>}
        {flagged.map((f) => (
          <BookingLink
            key={f.hostId}
            href={`/admin/hosts/${f.hostId}#cancellations`}
            title={hostName(f.hostId)}
            meta={L(`${f.count} pembatalan dalam ${settings.host_cancel_flag_days} hari`, `${f.count} cancellations within ${settings.host_cancel_flag_days} days`)}
            tags={<span className="tag tag-warn">{L('Semak hos', 'Review host')}</span>}
          />
        ))}
      </Section>

      <Section id="payments" title={`${L('Bayaran perlu perhatian', 'Payments needing attention')} (${(attention.data?.length ?? 0) + refundProblems.length})`}>
        {(attention.data ?? []).length + refundProblems.length === 0 && <Empty>{L('Tiada isu bayaran.', 'No payment issues.')}</Empty>}
        {(attention.data ?? []).map((b) => (
          <BookingLink
            key={b.id}
            href={`/admin/bookings/${b.id}#payment`}
            title={b.customer_name}
            meta={`${b.reference} · ${formatRM(b.total_sen)}`}
            tags={<span className={b.payment_status === 'needs_attention' ? 'tag tag-danger' : 'tag tag-warn'}>{L(...PAYMENT_STATUS[b.payment_status])}</span>}
          />
        ))}
        {refundProblems.map((row) => {
          const booking = one(row.bookings);
          return booking ? (
            <BookingLink
              key={row.id}
              href={`/admin/bookings/${booking.id}#payment`}
              title={booking.customer_name}
              meta={`${booking.reference} · ${L('bayaran balik', 'refund')} ${formatRM(row.amount_sen)}`}
              tags={<span className={row.status === 'failed' ? 'tag tag-danger' : 'tag tag-warn'}>{row.status === 'failed' ? L('Bayaran balik gagal', 'Refund failed') : L('Bayaran balik diproses', 'Refund pending')}</span>}
            />
          ) : null;
        })}
      </Section>

      <Section id="requests" title={`${L('Permintaan pelanggan', 'Customer requests')} (${requests.data?.length ?? 0})`}>
        {(requests.data ?? []).length === 0 && <Empty>{L('Tiada permintaan menunggu.', 'No requests waiting.')}</Empty>}
        {(requests.data ?? []).map((row) => {
          const booking = one(row.bookings as Joined<Ref>);
          return booking ? (
            <BookingLink key={row.id} href={`/admin/bookings/${booking.id}#requests`} title={booking.customer_name} meta={`${booking.reference} · ${formatDateTime(row.created_at, locale)}`} tags={<span className="tag tag-warn">{L(...REQUEST_KIND[row.kind])}</span>} />
          ) : null;
        })}
      </Section>

      {failedCount > 0 && (
        <p role="status" className="notice notice-danger font-semibold">
          {failedCount} {L('emel gagal dihantar selepas beberapa cubaan. Semak tetapan emel di Tetapan.', 'email(s) failed to send after several attempts. Check the email settings in Settings.')}{' '}
          <Link href="/admin/settings#integrations" className="underline">{L('Buka Tetapan', 'Open Settings')}</Link>
        </p>
      )}
    </div>
  );
}
