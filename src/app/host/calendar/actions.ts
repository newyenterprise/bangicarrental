'use server';

import type { FormState } from '@/lib/admin/form';
import { createBlock, removeBlock } from '@/lib/blocks';
import { assertHost, assertHostVehicle } from '@/lib/host/auth';
import { FORBIDDEN } from '@/lib/host/listings';

/** Blocks one of the host's own cars. Conflicts are shown first; the database constraint is the final guard. */
export async function createHostBlockAction(_prev: FormState, form: FormData): Promise<FormState> {
  let session;
  try {
    session = await assertHostVehicle(String(form.get('vehicle_id') ?? ''));
  } catch {
    return { error: FORBIDDEN };
  }
  return createBlock(form, { user: session.user, role: 'host' });
}

/** Removes a block on one of the host's own cars. Bookings and checkout holds cannot be removed. */
export async function removeHostBlockAction(_prev: FormState, form: FormData): Promise<FormState> {
  let session;
  try {
    session = await assertHost();
  } catch {
    return { error: FORBIDDEN };
  }
  return removeBlock(String(form.get('occupancy_id') ?? ''), { user: session.user, role: 'host' }, session.host.id);
}
