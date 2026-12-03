'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { describeConflicts, findConflicts } from '@/lib/admin/data';
import { INVALID_INPUT, dbError, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDateTime, parseKlLocal } from '@/lib/time';

const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];
const Uuid = z.string().uuid();

async function admin(): Promise<SessionUser | null> {
  try {
    return await assertAdmin();
  } catch {
    return null;
  }
}

/** Blocks a unit for personal use or maintenance. Conflicts are shown first; the database constraint is the final guard. */
export async function createBlockAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const vehicleId = Uuid.safeParse(form.get('vehicle_id'));
  const start = parseKlLocal(str(form, 'from'));
  const end = parseKlLocal(str(form, 'to'));
  const reason = str(form, 'reason');
  if (!vehicleId.success || !start || !end || !['personal', 'maintenance', 'other'].includes(reason)) return { error: INVALID_INPUT, values };
  if (end <= start) return { error: dbError({ message: 'INVALID_PERIOD' }), values };

  const conflicts = await findConflicts(vehicleId.data, start, end);
  if (conflicts.length) return { error: describeConflicts(conflicts, formatDateTime), values };

  const db = createServiceClient();
  const { data, error } = await db
    .from('occupancy')
    .insert({
      vehicle_id: vehicleId.data,
      period: `[${start.toISOString()},${end.toISOString()})`,
      kind: 'block',
      reason,
      note: str(form, 'note').slice(0, 500),
      created_by: actor.id,
    })
    .select('id')
    .single();
  // 23P01 = exclusion violation: someone booked or blocked these dates a moment ago.
  if (error || !data) return { error: dbError(error), values };
  await audit({ actor, action: 'block.created', entityType: 'occupancy', entityId: data.id, metadata: { vehicle_id: vehicleId.data, starts_at: start.toISOString(), ends_at: end.toISOString(), reason } });
  revalidatePath('/admin/calendar');
  return { ok: ['Masa disekat.', 'Time blocked.'] };
}

export async function removeBlockAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const id = Uuid.safeParse(form.get('occupancy_id'));
  if (!id.success) return { error: INVALID_INPUT };
  const db = createServiceClient();
  // Only blocks can be removed here; bookings and holds go through their own flows.
  const { data } = await db.from('occupancy').delete().eq('id', id.data).eq('kind', 'block').select('id, vehicle_id, period');
  if (!data?.length) return { warn: ['Sekatan ini sudah tiada.', 'This block no longer exists.'] };
  await audit({ actor, action: 'block.removed', entityType: 'occupancy', entityId: id.data, metadata: { vehicle_id: data[0].vehicle_id, period: data[0].period } });
  revalidatePath('/admin/calendar');
  return { ok: ['Sekatan dibuang.', 'Block removed.'] };
}
