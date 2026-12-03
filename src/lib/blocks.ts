import 'server-only';
import { revalidatePath } from 'next/cache';
import { describeConflicts, findConflicts } from './admin/data';
import { INVALID_INPUT, dbError, echo, str, type FormState } from './admin/form';
import { audit } from './audit';
import type { SessionUser } from './auth';
import { UUID } from './renter/data';
import { createServiceClient } from './supabase/server';
import { formatDateTime, parseKlLocal } from './time';

export const BLOCK_REASONS = ['personal', 'maintenance', 'other'] as const;

/** Who is blocking: an admin on any car, or a host on one of their own (the caller checked which). */
type BlockActor = { user: SessionUser; role: 'admin' | 'host' };

function refresh(): void {
  revalidatePath('/admin/calendar');
  revalidatePath('/host/calendar');
}

/**
 * Blocks a car for personal use or maintenance. The caller has checked that the actor may block this car.
 * Anything already on those dates is shown instead; the database exclusion constraint is the final guard.
 */
export async function createBlock(form: FormData, actor: BlockActor): Promise<FormState> {
  const values = echo(form);
  const vehicleId = str(form, 'vehicle_id');
  const start = parseKlLocal(str(form, 'from'));
  const end = parseKlLocal(str(form, 'to'));
  const reason = str(form, 'reason');
  if (!UUID.test(vehicleId) || !start || !end || !(BLOCK_REASONS as readonly string[]).includes(reason)) return { error: INVALID_INPUT, values };
  if (end <= start) return { error: dbError({ message: 'INVALID_PERIOD' }), values };

  const conflicts = await findConflicts(vehicleId, start, end);
  if (conflicts.length) return { error: describeConflicts(conflicts, formatDateTime), values };

  const { data, error } = await createServiceClient()
    .from('occupancy')
    .insert({
      vehicle_id: vehicleId,
      period: `[${start.toISOString()},${end.toISOString()})`,
      kind: 'block',
      reason,
      note: str(form, 'note').slice(0, 500),
      created_by: actor.user.id,
    })
    .select('id')
    .single();
  // 23P01 = exclusion violation: someone booked or blocked these dates a moment ago.
  if (error || !data) return { error: dbError(error), values };
  await audit({
    actor: actor.user,
    action: 'block.created',
    entityType: 'occupancy',
    entityId: data.id,
    metadata: { vehicle_id: vehicleId, starts_at: start.toISOString(), ends_at: end.toISOString(), reason, by: actor.role },
  });
  refresh();
  return { ok: ['Masa disekat.', 'Time blocked.'] };
}

/**
 * Removes a block. Bookings and checkout holds are never removed here; they go through their own flows.
 * With onlyHostId, a block on a car of any other host is treated as not there.
 */
export async function removeBlock(occupancyId: string, actor: BlockActor, onlyHostId?: string): Promise<FormState> {
  if (!UUID.test(occupancyId)) return { error: INVALID_INPUT };
  const gone: FormState = { warn: ['Sekatan ini sudah tiada.', 'This block no longer exists.'] };
  const db = createServiceClient();
  let query = db.from('occupancy').delete().eq('id', occupancyId).eq('kind', 'block');
  if (onlyHostId) {
    const { data: row } = await db.from('occupancy').select('vehicle_id').eq('id', occupancyId).eq('kind', 'block').maybeSingle();
    if (!row) return gone;
    const { data: vehicle } = await db.from('vehicles').select('id').eq('id', row.vehicle_id).eq('host_id', onlyHostId).maybeSingle();
    if (!vehicle) return gone;
    query = query.eq('vehicle_id', vehicle.id);
  }
  const { data } = await query.select('id, vehicle_id, period');
  if (!data?.length) return gone;
  await audit({ actor: actor.user, action: 'block.removed', entityType: 'occupancy', entityId: occupancyId, metadata: { vehicle_id: data[0].vehicle_id, period: data[0].period, by: actor.role } });
  refresh();
  return { ok: ['Sekatan dibuang.', 'Block removed.'] };
}
