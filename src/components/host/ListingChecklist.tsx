import type { Msg } from '@/lib/admin/form';
import { LISTING_GAP } from '@/lib/admin/labels';
import { rateIssueMessage } from '@/lib/host/limits';
import { tooOldMessage } from '@/lib/host/listings';
import type { ListingBlockers } from '@/lib/host/rules';
import type { VehicleModel } from '@/lib/types';

type L = (ms: string, en: string) => string;

/**
 * What still stops a car from being listed. Empty means ready. For a business car, what is worth adding
 * but does not stop it is listed separately, as a warning.
 */
export function ListingChecklist({ blockers, model, maxAgeYears, L }: { blockers: ListingBlockers; model: VehicleModel; maxAgeYears: number; L: L }) {
  const items: Msg[] = [
    ...blockers.missing.map((gap) => LISTING_GAP[gap]),
    ...blockers.rate.map((issue) => rateIssueMessage(issue, model)),
    ...(blockers.tooOld ? [tooOldMessage(maxAgeYears)] : []),
  ];
  const warnings: Msg[] = [
    ...blockers.warnings.missing.map((gap) => LISTING_GAP[gap]),
    ...(blockers.warnings.tooOld ? [tooOldMessage(maxAgeYears)] : []),
  ];
  const warningList = warnings.length > 0 && (
    <div className="notice notice-warn mt-3 text-sm" data-testid="checklist-warnings">
      <p className="font-semibold">{L('Disyorkan, tetapi tidak menghalang penyenaraian:', 'Recommended, but does not stop listing:')}</p>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {warnings.map(([ms, en]) => (
          <li key={ms}>{L(ms, en)}</li>
        ))}
      </ul>
    </div>
  );
  if (items.length === 0) {
    return (
      <>
        <p className="notice text-sm" data-testid="checklist-ready">{L('Semua yang diperlukan sudah lengkap.', 'Everything needed is complete.')}</p>
        {warningList}
      </>
    );
  }
  return (
    <div data-testid="checklist">
      <p className="text-sm font-semibold">{L('Masih diperlukan:', 'Still needed:')}</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
        {items.map(([ms, en]) => (
          <li key={ms}>{L(ms, en)}</li>
        ))}
      </ul>
      {warningList}
    </div>
  );
}
