'use server';

import { type FormState, type Msg } from '@/lib/admin/form';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { createBlock, removeBlock } from '@/lib/blocks';

const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];

async function admin(): Promise<SessionUser | null> {
  try {
    return await assertAdmin();
  } catch {
    return null;
  }
}

/** Blocks any car for personal use or maintenance. Conflicts are shown first; the database constraint is the final guard. */
export async function createBlockAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  return createBlock(form, { user: actor, role: 'admin' });
}

export async function removeBlockAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  return removeBlock(String(form.get('occupancy_id') ?? ''), { user: actor, role: 'admin' });
}
