import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from './supabase/server';

/**
 * Notes about a handover that only admins and the car's host may read: why the car could not be handed over, and the
 * problem found at the return. They live in handover_notes, never on the booking or the handover, because the renter
 * reads every column of those. A return's problem note can be corrected; each correction is a new row and the latest counts.
 */
export type HandoverNoteKind = 'refused' | 'problem';

export type HandoverNotes = { refused: string | null; problem: string | null };

/**
 * The latest note of each kind on a booking. Pass the client the page already reads with: the admin's service client,
 * or the host's own client (row level security lets the host read the notes on their own bookings only).
 */
export async function readHandoverNotes(bookingId: string, db: SupabaseClient = createServiceClient()): Promise<HandoverNotes> {
  const { data, error } = await db
    .from('handover_notes')
    .select('kind, note, created_at')
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(`handover notes not read: ${error.code}`);
  const rows = (data ?? []) as { kind: HandoverNoteKind; note: string }[];
  return {
    refused: rows.find((r) => r.kind === 'refused')?.note ?? null,
    problem: rows.find((r) => r.kind === 'problem')?.note ?? null,
  };
}

/** Records a note with the service client. Call only after the writer's permission was checked. */
export async function writeHandoverNote(input: { bookingId: string; kind: HandoverNoteKind; note: string; by: string | null }): Promise<{ error: { code?: string; message?: string } | null }> {
  const { error } = await createServiceClient()
    .from('handover_notes')
    .insert({ booking_id: input.bookingId, kind: input.kind, note: input.note, created_by: input.by });
  return { error };
}
