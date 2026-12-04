import 'server-only';
import { env } from '../env';
import { getSettings } from '../settings';
import { createServiceClient } from '../supabase/server';
import type { Locale } from '../i18n/config';
import type { Booking } from '../types';
import { BOOKINGLESS_TEMPLATES, HOST_BOOKING_TEMPLATES, renderEmail, type EmailTemplate } from './templates';

type EnqueueInput = {
  /** Same key = same email. A replayed webhook or double click cannot send it twice. */
  dedupeKey: string;
  /**
   * A real address, 'admin' to resolve the operator's alert address when sending, or 'host'
   * to resolve the email of the booking's host (the admin address for the business host).
   */
  to: string;
  locale: Locale;
  template: EmailTemplate;
  /** Left out for an email about a driver on the renter's account or a host application (see BOOKINGLESS_TEMPLATES). */
  bookingId?: string | null;
  data?: Record<string, unknown>;
};

/** Queues an email. Sending happens separately, so a mail outage never loses the action. */
export async function enqueueEmail(input: EnqueueInput): Promise<void> {
  const { error } = await createServiceClient().from('email_outbox').upsert(
    {
      dedupe_key: input.dedupeKey,
      to_email: input.to,
      locale: input.locale,
      template: input.template,
      booking_id: input.bookingId ?? null,
      data: input.data ?? {},
    },
    { onConflict: 'dedupe_key', ignoreDuplicates: true },
  );
  if (error) console.error('[email] enqueue failed', input.template, error.code);
}

const MAX_ATTEMPTS = 8;

/**
 * The address for a booking's host: their account email, or null for the business host
 * (no account), whose mail goes to the admin alert address. 'gone' means retrying cannot help.
 */
async function resolveHostEmail(
  db: ReturnType<typeof createServiceClient>,
  hostId: string,
): Promise<{ state: 'ok'; email: string | null } | { state: 'gone'; reason: string }> {
  const { data: host, error: hostError } = await db.from('hosts').select('user_id').eq('id', hostId).maybeSingle();
  // A failed read is retried; only a host that is really not there is given up on.
  if (hostError) throw new Error('host lookup failed');
  if (!host) return { state: 'gone', reason: 'Host no longer exists' };
  if (!host.user_id) return { state: 'ok', email: null };
  const { data, error } = await db.auth.admin.getUserById(host.user_id);
  if (error) throw new Error('host lookup failed');
  if (!data.user?.email) return { state: 'gone', reason: 'Host has no email address' };
  return { state: 'ok', email: data.user.email };
}

type OutboxRow = {
  id: string;
  to_email: string;
  locale: Locale;
  template: EmailTemplate;
  data: Record<string, unknown>;
  booking_id: string | null;
  attempts: number;
};

/**
 * Sends due emails. Safe to run from overlapping scheduler ticks and across
 * restarts: rows are claimed with SKIP LOCKED and retried with a growing delay.
 */
export async function processOutbox(limit = 20): Promise<{ sent: number; failed: number; waiting: number }> {
  const db = createServiceClient();
  const { data: rows, error } = await db.rpc('claim_outbox', { p_limit: limit });
  if (error) throw new Error('claim_outbox failed');
  const result = { sent: 0, failed: 0, waiting: 0 };
  if (!rows?.length) return result;

  const settings = await getSettings();
  const from = settings.email_from.trim() || env.emailFrom;
  const replyTo = settings.email_reply_to.trim() || settings.contact_email.trim() || undefined;
  const adminTo = settings.admin_alert_email.trim() || env.adminAlertEmail || settings.contact_email.trim();
  const logOnly = process.env.EMAIL_DELIVERY === 'log';

  for (const row of rows as OutboxRow[]) {
    const fail = async (message: string, final = false) => {
      const giveUp = final || row.attempts >= MAX_ATTEMPTS;
      const delayMinutes = Math.min(360, 2 ** row.attempts);
      await db
        .from('email_outbox')
        .update({
          status: giveUp ? 'failed' : 'pending',
          last_error: message.slice(0, 300),
          next_attempt_at: new Date(Date.now() + delayMinutes * 60_000).toISOString(),
        })
        .eq('id', row.id);
      if (giveUp) result.failed += 1;
      else result.waiting += 1;
    };

    try {
      // A driver or host-application email is queued without a booking; every other email is about one.
      let booking: Booking | null = null;
      if (row.booking_id) {
        const { data, error: bookingError } = await db.from('bookings').select('*').eq('id', row.booking_id).maybeSingle();
        // As for the host: a failed read is retried, not taken for a deleted booking.
        if (bookingError) throw new Error('booking lookup failed');
        booking = (data as Booking | null) ?? null;
      }
      if (!booking && !(row.booking_id === null && BOOKINGLESS_TEMPLATES.has(row.template))) {
        await fail(row.booking_id ? 'Booking no longer exists' : 'Email has no booking', true);
        continue;
      }
      let to = row.to_email === 'admin' ? adminTo : row.to_email;
      if (row.to_email === 'host') {
        if (!booking) {
          await fail('Host email has no booking', true);
          continue;
        }
        const host = await resolveHostEmail(db, booking.host_id);
        if (host.state === 'gone') {
          await fail(host.reason, true);
          continue;
        }
        to = host.email ?? adminTo;
      }
      if (!to) {
        await fail('No admin alert email configured');
        continue;
      }
      const { data: model } = booking
        ? await db.from('vehicle_models').select('name').eq('id', booking.model_id).maybeSingle()
        : { data: null };
      // The host's emails name the specific car. A failed read is retried rather than sent without it.
      let registrationNo = '';
      if (booking && HOST_BOOKING_TEMPLATES.has(row.template)) {
        const { data: vehicle, error: vehicleError } = await db.from('vehicles').select('registration_no').eq('id', booking.vehicle_id).maybeSingle();
        if (vehicleError) throw new Error('vehicle lookup failed');
        registrationNo = (vehicle?.registration_no as string | undefined) ?? '';
      }
      const email = renderEmail(row.template, {
        booking,
        modelName: model?.name ?? '',
        registrationNo,
        settings,
        locale: row.locale,
        data: row.data,
        appUrl: env.appUrl,
      });

      if (logOnly) {
        // Development only: subject and recipient domain, never the body.
        console.info(`[email:log] ${row.template} -> *@${to.split('@')[1] ?? '?'} :: ${email.subject}`);
      } else {
        if (!env.resendApiKey || !from) {
          await fail('Email is not configured (RESEND_API_KEY / sender address)');
          continue;
        }
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.resendApiKey}`,
            'Content-Type': 'application/json',
            // Resend also de-duplicates on this key if a send is retried after a timeout.
            'Idempotency-Key': `outbox-${row.id}`,
          },
          body: JSON.stringify({ from, to: [to], reply_to: replyTo, subject: email.subject, html: email.html, text: email.text }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
          await fail(`Resend responded ${response.status}`);
          continue;
        }
      }
      await db.from('email_outbox').update({ status: 'sent', sent_at: new Date().toISOString(), last_error: null }).eq('id', row.id);
      result.sent += 1;
    } catch (err) {
      await fail(err instanceof Error ? err.name : 'send error');
    }
  }
  return result;
}
