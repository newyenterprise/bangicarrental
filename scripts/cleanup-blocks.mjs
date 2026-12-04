// The occupancy step of scripts/cleanup-test-data.mjs, in a file of its own so it can be tested.

/**
 * Removes the admin blocks (occupancy rows of kind 'block') on the given cars, in chunks of 100, and returns how many
 * were removed. A booking's or a checkout hold's row is never touched here: it goes with its booking, and a car that
 * still has one (a booking made with a real email) is then refused by the database when the car is removed.
 * Throws on the first failed query.
 * @param {{ from: (table: string) => any }} db a Supabase service client
 * @param {string[]} carIds
 * @returns {Promise<number>}
 */
export async function removeCarBlocks(db, carIds) {
  let count = 0;
  for (let i = 0; i < carIds.length; i += 100) {
    const chunk = carIds.slice(i, i + 100);
    const { data, error } = await db.from('occupancy').delete().eq('kind', 'block').in('vehicle_id', chunk).select('id');
    if (error) throw new Error(error.message ?? 'occupancy not removed');
    count += (data ?? []).length;
  }
  return count;
}
