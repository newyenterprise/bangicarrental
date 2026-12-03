import type { Host } from '../types';

export type HostChoice = { id: string; label: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The hosts to filter a list by, the business first and then by name. */
export function hostChoices(hosts: Pick<Host, 'id' | 'is_business' | 'display_name' | 'legal_name'>[], L: (ms: string, en: string) => string): HostChoice[] {
  const name = (h: Pick<Host, 'display_name' | 'legal_name'>) => h.display_name || h.legal_name || '-';
  return [...hosts]
    .sort((a, b) => Number(b.is_business) - Number(a.is_business) || name(a).localeCompare(name(b)))
    .map((h) => ({ id: h.id, label: h.is_business ? `${L('Perniagaan', 'The business')} · ${name(h)}` : name(h) }));
}

/** The host id from the query string when it is one of the choices; an empty string (all hosts) otherwise. */
export function hostFilterValue(raw: unknown, choices: HostChoice[]): string {
  return typeof raw === 'string' && UUID.test(raw) && choices.some((c) => c.id === raw) ? raw : '';
}
