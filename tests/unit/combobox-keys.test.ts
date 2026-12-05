import { describe, expect, it } from 'vitest';
import { comboboxKey } from '@/lib/combobox-keys';

describe('comboboxKey', () => {
  it('moves the highlight down, from none to the first, and wraps at the end', () => {
    expect(comboboxKey('ArrowDown', -1, 3, true)).toEqual({ active: 0, pick: false, close: false, preventDefault: true });
    expect(comboboxKey('ArrowDown', 0, 3, true).active).toBe(1);
    expect(comboboxKey('ArrowDown', 2, 3, true).active).toBe(0);
  });

  it('moves the highlight up, from none to the last, and wraps at the start', () => {
    expect(comboboxKey('ArrowUp', -1, 3, true).active).toBe(2);
    expect(comboboxKey('ArrowUp', 2, 3, true).active).toBe(1);
    expect(comboboxKey('ArrowUp', 0, 3, true).active).toBe(2);
  });

  it('picks the highlighted option on Enter and never lets Enter send the form', () => {
    expect(comboboxKey('Enter', 1, 3, true)).toEqual({ active: 1, pick: true, close: false, preventDefault: true });
    expect(comboboxKey('Enter', -1, 3, true)).toMatchObject({ pick: false, preventDefault: true });
    expect(comboboxKey('Enter', 5, 3, true)).toMatchObject({ pick: false, preventDefault: true });
    expect(comboboxKey('Enter', 0, 0, false)).toMatchObject({ pick: false, preventDefault: true });
  });

  it('closes the list on Escape and clears the highlight', () => {
    expect(comboboxKey('Escape', 2, 3, true)).toEqual({ active: -1, pick: false, close: true, preventDefault: true });
  });

  it('does nothing while the list is closed or empty, and for other keys', () => {
    for (const key of ['ArrowDown', 'ArrowUp', 'Escape']) {
      expect(comboboxKey(key, -1, 3, false), key).toEqual({ active: -1, pick: false, close: false, preventDefault: false });
      expect(comboboxKey(key, -1, 0, true), key).toEqual({ active: -1, pick: false, close: false, preventDefault: false });
    }
    expect(comboboxKey('a', 1, 3, true)).toEqual({ active: 1, pick: false, close: false, preventDefault: false });
    expect(comboboxKey('Tab', 1, 3, true).preventDefault).toBe(false);
  });
});
