export type LaunchItem = {
  key: string;
  done: boolean;
  ms: string;
  en: string;
  href: string;
  /** 'community' items are needed before community bookings open, not before the business's own bookings. */
  scope?: 'business' | 'community';
};

/**
 * Splits the checklist. Only the business items count toward `complete` (and so toward opening live
 * bookings), exactly as before hosts existed; the community items decide `communityReady`.
 */
export function splitLaunchItems(all: LaunchItem[]): { items: LaunchItem[]; communityItems: LaunchItem[]; complete: boolean; communityReady: boolean } {
  const communityItems = all.filter((i) => i.scope === 'community');
  const items = all.filter((i) => i.scope !== 'community');
  return { items, communityItems, complete: items.every((i) => i.done), communityReady: communityItems.every((i) => i.done) };
}
