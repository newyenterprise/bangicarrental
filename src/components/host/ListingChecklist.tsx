import type { Msg } from '@/lib/admin/form';
import { LISTING_GAP } from '@/lib/admin/labels';
import { rateIssueMessage } from '@/lib/host/limits';
import { tooOldMessage } from '@/lib/host/listings';
import type { ListingBlockers } from '@/lib/host/rules';
import type { VehicleModel } from '@/lib/types';

type L = (ms: string, en: string) => string;

/** What still stops a car from being listed. Empty means ready. */
export function ListingChecklist({ blockers, model, maxAgeYears, L }: { blockers: ListingBlockers; model: VehicleModel; maxAgeYears: number; L: L }) {
  const items: Msg[] = [
    ...blockers.missing.map((gap) => LISTING_GAP[gap]),
    ...blockers.rate.map((issue) => rateIssueMessage(issue, model)),
    ...(blockers.tooOld ? [tooOldMessage(maxAgeYears)] : []),
  ];
  if (items.length === 0) {
    return <p className="notice text-sm" data-testid="checklist-ready">{L('Semua yang diperlukan sudah lengkap.', 'Everything needed is complete.')}</p>;
  }
  return (
    <div data-testid="checklist">
      <p className="text-sm font-semibold">{L('Masih diperlukan:', 'Still needed:')}</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
        {items.map(([ms, en]) => (
          <li key={ms}>{L(ms, en)}</li>
        ))}
      </ul>
    </div>
  );
}
