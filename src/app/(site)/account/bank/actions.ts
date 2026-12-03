'use server';

import { revalidatePath } from 'next/cache';
import { audit } from '@/lib/audit';
import { getSessionUser } from '@/lib/auth';
import { parseBankDetails, type BankDetails, type BankField } from '@/lib/bank-details';
import { createServiceClient } from '@/lib/supabase/server';

export type BankState = {
  ok?: boolean;
  /** Key in d.bank */
  error?: 'errBankName' | 'errAccountName' | 'errAccountNo' | 'errFailed' | 'errSignedOut';
  /** What was typed, so a refused save keeps it. */
  values?: BankDetails;
};

const FIELD_ERROR: Record<BankField, NonNullable<BankState['error']>> = {
  bank_name: 'errBankName',
  account_name: 'errAccountName',
  account_no: 'errAccountNo',
};

/**
 * The signed-in renter saves the bank account their refunds by bank transfer are paid to. Details belong to
 * the account (a guest booking has none until its renter signs in). The audit entry says that details were
 * saved, never what they were: the account number is not written to the audit log, emails or logs.
 */
export async function saveBankDetailsAction(_prev: BankState, form: FormData): Promise<BankState> {
  const user = await getSessionUser();
  if (!user) return { error: 'errSignedOut' };
  const typed = {
    bank_name: String(form.get('bank_name') ?? ''),
    account_name: String(form.get('account_name') ?? ''),
    account_no: String(form.get('account_no') ?? ''),
  };
  const parsed = parseBankDetails(typed);
  if (!parsed.ok) return { error: FIELD_ERROR[parsed.field], values: typed };

  const { error } = await createServiceClient()
    .from('renter_bank_details')
    .upsert({ user_id: user.id, ...parsed.value, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  if (error) {
    console.error('[bank] details not saved', error.code);
    return { error: 'errFailed', values: typed };
  }
  await audit({ actor: user, action: 'bank_details.saved', entityType: 'renter_bank_details', entityId: user.id });
  revalidatePath('/account/bank');
  revalidatePath('/admin/refunds');
  return { ok: true, values: parsed.value };
}
