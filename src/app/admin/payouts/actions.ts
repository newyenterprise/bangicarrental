'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { INVALID_INPUT, dbError, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { ownerContact } from '@/lib/drivers';
import { enqueueEmail } from '@/lib/email/outbox';
import { formatRM, parseRM } from '@/lib/money';
import { createServiceClient } from '@/lib/supabase/server';

const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];
const Uuid = z.string().uuid();

async function admin(): Promise<SessionUser | null> {
  try {
    return await assertAdmin();
  } catch {
    return null;
  }
}

function refresh(): void {
  revalidatePath('/admin/payouts');
  revalidatePath('/host/earnings');
}

/** A community host, for the actions below: the business is paid directly and has no ledger. */
async function communityHost(hostId: string) {
  const { data, error } = await createServiceClient().from('hosts').select('id, user_id, is_business, display_name, legal_name').eq('id', hostId).maybeSingle();
  if (error || !data || data.is_business) return null;
  return data as { id: string; user_id: string | null; is_business: boolean; display_name: string; legal_name: string };
}

/**
 * Records the bank transfer the admin made to a host: every unpaid entry that is payable goes into one payout for
 * their sum, which must still be the amount the page showed (expected_sen); if it changed meanwhile nothing is
 * recorded. A double submit finds nothing left to pay and answers with the payout already recorded. The host is
 * told by email. The audit keeps the amount, the number of entries and the reference; never the bank details.
 */
export async function recordPayoutAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const hostId = Uuid.safeParse(form.get('host_id'));
  const reference = str(form, 'reference').slice(0, 200);
  const note = str(form, 'note').slice(0, 1000);
  // The amount the page showed, which is what the admin transferred.
  const expected = Number(str(form, 'expected_sen'));
  if (!hostId.success || !Number.isInteger(expected) || expected <= 0) return { error: INVALID_INPUT, values };
  if (!reference) return { error: dbError({ message: 'REFERENCE_REQUIRED' }), values };
  const host = await communityHost(hostId.data);
  if (!host) return { error: INVALID_INPUT, values };

  const db = createServiceClient();
  const { data, error } = await db.rpc('record_host_payout', {
    p_host_id: host.id,
    p_reference: reference,
    p_note: note,
    p_actor: actor.id,
    p_expected_sen: expected,
  });
  if (error) {
    // Something was added to or taken off what the host is owed after the page was opened: nothing was recorded.
    // The page is refreshed with the new amount, so the admin sees it without reloading by hand.
    if (error.message?.includes('AMOUNT_CHANGED')) {
      refresh();
      return {
        error: [
          'Jumlah yang perlu dibayar kepada hos ini telah berubah sejak halaman dibuka. Tiada bayaran direkodkan. Halaman kini menunjukkan jumlah baharu: semak jumlahnya sebelum membayar.',
          'The amount owed to this host has changed since the page was opened. No payout was recorded. The page now shows the new amount: check it before paying.',
        ],
        values,
      };
    }
    if (error.message?.includes('NOTHING_TO_PAY')) {
      // Most likely the same form sent twice: the first payout took everything.
      const { data: earlier } = await db
        .from('host_payouts')
        .select('amount_sen, reference')
        .eq('host_id', host.id)
        .eq('reference', reference)
        .order('paid_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      refresh();
      if (earlier) {
        return {
          warn: [
            `Bayaran ini sudah direkodkan: ${formatRM(earlier.amount_sen)}, rujukan ${earlier.reference}. Tiada bayaran kedua direkodkan.`,
            `This payout was already recorded: ${formatRM(earlier.amount_sen)}, reference ${earlier.reference}. No second payout was recorded.`,
          ],
        };
      }
    }
    return { error: dbError(error), values };
  }
  const payout = data as { payout_id: string; amount_sen: number; entries: number };
  await audit({
    actor,
    action: 'host_payout.recorded',
    entityType: 'host_payout',
    entityId: payout.payout_id,
    metadata: { host_id: host.id, amount_sen: payout.amount_sen, entries: payout.entries, reference },
  });

  // The host is told in their own language. A failed lookup never undoes the payout.
  try {
    const contact = await ownerContact(host.user_id);
    if (contact) {
      await enqueueEmail({
        dedupeKey: `host_payout_sent:${payout.payout_id}`,
        to: contact.email,
        locale: contact.locale,
        template: 'host_payout_sent',
        data: { name: host.display_name || host.legal_name, amount_sen: payout.amount_sen, reference },
      });
    }
  } catch {
    console.error('[payout] could not queue the payout email', payout.payout_id);
  }

  refresh();
  return {
    ok: [
      `Bayaran ${formatRM(payout.amount_sen)} kepada ${host.display_name || host.legal_name} direkodkan. Hos dimaklumkan melalui emel.`,
      `Payout of ${formatRM(payout.amount_sen)} to ${host.display_name || host.legal_name} recorded. The host was emailed.`,
    ],
  };
}

/**
 * Records a penalty (taken off what the host is owed) or an adjustment (either way: a minus sign takes it off) on
 * a community host's ledger, with a note the host sees. Idempotent per rendered form.
 */
export async function recordLedgerEntryAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const hostId = Uuid.safeParse(form.get('host_id'));
  const key = Uuid.safeParse(form.get('idempotency_key'));
  const kind = str(form, 'kind');
  const rawAmount = str(form, 'amount');
  const note = str(form, 'note').slice(0, 1000);
  if (!hostId.success || !key.success) return { error: INVALID_INPUT, values };
  if (kind !== 'penalty' && kind !== 'adjustment') return { error: dbError({ message: 'INVALID_KIND' }), values };
  const negative = rawAmount.startsWith('-');
  const amount = parseRM(rawAmount.replace(/^-\s*/, ''));
  if (!amount || amount <= 0) {
    return { error: ['Masukkan jumlah dalam RM, contohnya 50 atau -50 untuk pelarasan yang mengurangkan.', 'Enter an amount in RM, for example 50, or -50 for an adjustment that takes off.'], values };
  }
  if (note.length < 3) return { error: dbError({ message: 'NOTE_REQUIRED' }), values };
  // A penalty always takes off what is owed; an adjustment adds unless it starts with a minus sign.
  const amountSen = kind === 'penalty' || negative ? -amount : amount;
  const host = await communityHost(hostId.data);
  if (!host) return { error: INVALID_INPUT, values };

  const { data, error } = await createServiceClient().rpc('record_host_ledger_entry', {
    p_host_id: host.id,
    p_booking_id: null,
    p_kind: kind,
    p_amount_sen: amountSen,
    p_note: note,
    p_idempotency_key: `entry:${key.data}`,
    p_actor: actor.id,
  });
  if (error) return { error: dbError(error), values };
  if (data === 'duplicate') return { warn: ['Catatan ini sudah direkodkan.', 'This entry was already recorded.'] };
  await audit({ actor, action: `host_ledger.${kind}`, entityType: 'host', entityId: host.id, metadata: { amount_sen: amountSen } });
  refresh();
  return {
    ok: [
      `${kind === 'penalty' ? 'Penalti' : 'Pelarasan'} ${formatRM(amountSen)} direkodkan untuk ${host.display_name || host.legal_name}.`,
      `${kind === 'penalty' ? 'Penalty' : 'Adjustment'} of ${formatRM(amountSen)} recorded for ${host.display_name || host.legal_name}.`,
    ],
  };
}
