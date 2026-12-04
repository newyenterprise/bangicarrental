import { describe, expect, it } from 'vitest';
import { removeCarBlocks } from '../../scripts/cleanup-blocks.mjs';
import { fakeSupabase, hasFilter } from './fake-supabase';

describe('the cleanup script\'s occupancy step', () => {
  it('removes only the admin blocks on the test hosts\' cars, never a booking\'s or a hold\'s row', async () => {
    const fake = fakeSupabase(() => ({ data: [{ id: 'o1' }, { id: 'o2' }] }));
    expect(await removeCarBlocks(fake.client, ['car-1', 'car-2'])).toBe(2);
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0];
    expect(call).toMatchObject({ table: 'occupancy', op: 'delete' });
    expect(hasFilter(call, 'eq', 'kind', 'block')).toBe(true);
    expect(hasFilter(call, 'in', 'vehicle_id')).toBe(true);
  });

  it('works through the cars in chunks and does nothing for none', async () => {
    const fake = fakeSupabase(() => ({ data: [] }));
    await removeCarBlocks(fake.client, Array.from({ length: 250 }, (_, i) => `car-${i}`));
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls.every((c) => hasFilter(c, 'eq', 'kind', 'block'))).toBe(true);
    const empty = fakeSupabase(() => ({ data: [] }));
    expect(await removeCarBlocks(empty.client, [])).toBe(0);
    expect(empty.calls).toHaveLength(0);
  });

  it('stops on a failed query', async () => {
    const fake = fakeSupabase(() => ({ error: { message: 'permission denied' } }));
    await expect(removeCarBlocks(fake.client, ['car-1'])).rejects.toThrow('permission denied');
  });
});
