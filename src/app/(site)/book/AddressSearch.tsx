'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '@/lib/i18n/client';

type Suggestion = { placeId: string; text: string };
type Search = { status: 'idle' | 'searching' | 'done' | 'unavailable'; suggestions: Suggestion[] };

const DEBOUNCE_MS = 300;
const MIN_CHARS = 3;
const MAX_CHARS = 120;

/**
 * The address of one direction, picked from suggestions. What the renter types goes only to the server's suggestion
 * route (/api/places/autocomplete), 300 ms after typing stops, with one session token per search; the typed text is
 * never part of the form. Picking a suggestion puts its place id in the hidden `name` field and submits the
 * surrounding GET form, so the page prices the address on the server. Until then the field keeps `placeId`, the
 * place picked before, so changing the other direction never loses it.
 */
export function AddressSearch({ name, label, placeId }: { name: 'pickup_pid' | 'return_pid'; label: string; placeId?: string }) {
  const { d, locale } = useI18n();
  const inputId = useId();
  const listId = useId();
  const hidden = useRef<HTMLInputElement>(null);
  const token = useRef<string | null>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<Search>({ status: 'idle', suggestions: [] });

  useEffect(() => {
    const q = query.trim();
    if (q.length < MIN_CHARS || q.length > MAX_CHARS) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      // One token per search session: the typing and the final lookup are billed by Google as one.
      token.current ??= crypto.randomUUID();
      setSearch((s) => ({ ...s, status: 'searching' }));
      try {
        const params = new URLSearchParams({ q, token: token.current, locale });
        const response = await fetch(`/api/places/autocomplete?${params}`, { signal: controller.signal, cache: 'no-store' });
        const data = (await response.json()) as { suggestions?: Suggestion[]; unavailable?: true };
        if (!response.ok || data.unavailable) {
          setSearch({ status: 'unavailable', suggestions: [] });
          return;
        }
        setSearch({ status: 'done', suggestions: (data.suggestions ?? []).slice(0, 5) });
      } catch {
        if (!controller.signal.aborted) setSearch({ status: 'unavailable', suggestions: [] });
      }
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, locale]);

  const pick = (suggestion: Suggestion) => {
    const field = hidden.current;
    if (!field) return;
    field.value = suggestion.placeId;
    token.current = null;
    field.form?.requestSubmit();
  };

  const tooShort = query.trim().length < MIN_CHARS;
  const open = !tooShort && search.status === 'done' && search.suggestions.length > 0;

  return (
    <div className="mt-2">
      {/* The place already picked stays in the form until another is picked. */}
      <input ref={hidden} type="hidden" name={name} defaultValue={placeId ?? ''} />
      <label className="field-label" htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        type="search"
        role="combobox"
        className="field-input"
        value={query}
        maxLength={MAX_CHARS}
        autoComplete="off"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={open}
        aria-describedby={`${inputId}-hint`}
        onChange={(e) => setQuery(e.target.value)}
        // Enter would send the form without an address picked.
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.preventDefault();
        }}
      />
      <p id={`${inputId}-hint`} className="field-hint">{d.book.addressHint}</p>
      <div aria-live="polite">
        {!tooShort && search.status === 'searching' && <p className="field-hint">{d.book.addressSearching}</p>}
        {!tooShort && search.status === 'unavailable' && (
          <p className="notice mt-2 text-sm" data-testid="address-unavailable">{d.book.addressUnavailable}</p>
        )}
        {!tooShort && search.status === 'done' && search.suggestions.length === 0 && <p className="field-hint">{d.book.addressNoMatch}</p>}
      </div>
      {open && (
        <ul id={listId} className="mt-2 divide-y divide-[#dce1d8] rounded-xl border border-[#dce1d8] bg-white" data-testid="address-suggestions">
          {search.suggestions.map((s) => (
            <li key={s.placeId}>
              <button type="button" className="block min-h-11 w-full px-3 py-2 text-left text-sm hover:bg-mist" onClick={() => pick(s)}>
                {s.text}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
