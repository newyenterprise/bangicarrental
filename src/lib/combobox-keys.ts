/**
 * The keyboard of a combobox with a list of options (the ARIA combobox pattern with a listbox popup), as a pure
 * function so it can be tested without a browser. `active` is the highlighted option, -1 for none.
 */
export type ComboboxKey = { active: number; pick: boolean; close: boolean; preventDefault: boolean };

/**
 * What a key does: Down and Up move the highlight (from none, Down goes to the first and Up to the last, and each wraps
 * round), Enter picks the highlighted option, Escape closes the list. Enter is always held back from the surrounding
 * form: the address search must never send the form with nothing picked. Other keys, and any key but Enter while the list is closed or empty, change nothing.
 */
export function comboboxKey(key: string, active: number, count: number, open: boolean): ComboboxKey {
  const none: ComboboxKey = { active, pick: false, close: false, preventDefault: false };
  if (key === 'Enter') return { ...none, pick: open && active >= 0 && active < count, preventDefault: true };
  if (!open || count === 0) return none;
  switch (key) {
    case 'ArrowDown':
      return { ...none, active: active < 0 || active >= count - 1 ? 0 : active + 1, preventDefault: true };
    case 'ArrowUp':
      return { ...none, active: active <= 0 || active >= count ? count - 1 : active - 1, preventDefault: true };
    case 'Escape':
      return { ...none, active: -1, close: true, preventDefault: true };
    default:
      return none;
  }
}
