'use server';

import { revalidatePath } from 'next/cache';
import { GENERIC_ERROR, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { assertHost } from '@/lib/host/auth';
import { HostContact } from '@/lib/host/details';
import { createServiceClient } from '@/lib/supabase/server';

const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];
const NOT_SAVED: Msg = [
  'Butiran tidak disimpan kerana akaun hos anda berubah. Muat semula halaman dan cuba lagi.',
  'Your details were not saved because your host account changed. Reload the page and try again.',
];

/**
 * An approved host changes how they appear and how they are paid. Their legal name, MyKad number,
 * address and postcode were checked by the admin and can only be changed by an admin, so they
 * are not read from the form at all.
 */
export async function saveHostDetailsAction(_prev: FormState, form: FormData): Promise<FormState> {
  let session;
  try {
    session = await assertHost();
  } catch {
    return { error: FORBIDDEN };
  }
  const values = echo(form);
  const fields = ['display_name', 'phone', 'bank_name', 'bank_account_name', 'bank_account_no'] as const;
  const parsed = HostContact.safeParse(Object.fromEntries(fields.map((name) => [name, str(form, name)])));
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))].join(', ');
    return { error: [`Semak medan ini: ${names}`, `Check these fields: ${names}`], values };
  }

  const { host, user } = session;
  const changed = fields.filter((name) => host[name] !== parsed.data[name]);
  if (changed.length === 0) return { ok: ['Tiada perubahan.', 'Nothing changed.'], values };
  const { data: updated, error } = await createServiceClient()
    .from('hosts')
    .update({ ...parsed.data, updated_at: new Date().toISOString() })
    .eq('id', host.id)
    .eq('user_id', user.id)
    .eq('status', 'approved')
    .select('id');
  if (error) return { error: GENERIC_ERROR, values };
  // No row: the host was suspended (or the account changed) after the page was opened. Nothing was saved.
  if (!updated?.length) return { error: NOT_SAVED, values };
  // Field names only: bank account numbers and phone numbers are not copied into the audit log.
  await audit({ actor: user, action: 'host.details_saved', entityType: 'host', entityId: host.id, metadata: { changed } });
  revalidatePath('/host/settings');
  revalidatePath('/host');
  return { ok: ['Butiran disimpan.', 'Details saved.'], values };
}
