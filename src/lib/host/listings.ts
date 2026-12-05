import 'server-only';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { INVALID_INPUT, GENERIC_ERROR, echo, str, type FormState, type Msg } from '../admin/form';
import { LISTING_GAP } from '../admin/labels';
import { audit } from '../audit';
import { getSessionUser, type SessionUser } from '../auth';
import { PRESET_NAMES } from '../cancellation-rules';
import { enqueueEmail } from '../email/outbox';
import { MapsUnavailable, geocode, mapsMode, type LatLng } from '../maps';
import { formatRM, parseRM } from '../money';
import { UUID } from '../renter/data';
import { getSettings } from '../settings';
import { createServiceClient } from '../supabase/server';
import { klDateKey } from '../time';
import type { Host, Settings, Vehicle, VehicleModel, VehiclePhoto } from '../types';
import { assertHostVehicle } from './auth';
import { rateIssueMessage } from './limits';
import {
  MAX_PICKUP_INSTRUCTIONS,
  descriptionChanges,
  hostCanEditListing,
  listingChangedKey,
  listingBlockers,
  needsReview,
  normalisePostcode,
  rateIssues,
  reportsUnreviewedChanges,
  statusAfterHostChange,
  vehicleAgeOk,
  type ListingBlockers,
  type UnreviewedChange,
} from './rules';

/** The papers a car needs, uploaded through POST /api/host/documents with a vehicle_id. */
export const CAR_DOCUMENT_KINDS = ['grant', 'road_tax', 'insurance'] as const;

export const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];
export const SUSPENDED_MESSAGE: Msg = ['Kereta ini digantung dan tidak boleh diubah. Hubungi kami.', 'This car is suspended and cannot be changed. Contact us.'];
export const CHANGED: Msg = [
  'Kereta ini berubah sejak halaman dibuka. Muat semula dan semak semula.',
  'The car changed since the page was opened. Reload and check again.',
];
/** Shown when an admin opens or tries to decide a car of their own host account: [Malay, English]. */
export const OWN_LISTING_MESSAGE: Msg = [
  'Anda tidak boleh memutuskan kereta anda sendiri. Minta admin lain.',
  'You cannot decide your own car. Ask another admin.',
];

export type CarActor = {
  user: SessionUser;
  /** 'admin' for any car that is not the admin's own; 'host' for the approved host who owns it. */
  role: 'host' | 'admin';
  vehicle: Vehicle;
  host: Host;
};

/**
 * Who is acting on this car, or null when nobody who may. An admin acts as admin on every car except one that
 * belongs to their own host account, which they handle like any host, so an admin who also hosts cannot skip review.
 */
export async function resolveCarActor(vehicleId: string): Promise<CarActor | null> {
  if (!UUID.test(vehicleId)) return null;
  const user = await getSessionUser();
  if (!user) return null;
  const db = createServiceClient();
  if (user.role === 'admin') {
    const { data: vehicle } = await db.from('vehicles').select('*').eq('id', vehicleId).maybeSingle();
    if (!vehicle) return null;
    const { data: host } = await db.from('hosts').select('*').eq('id', (vehicle as Vehicle).host_id).maybeSingle();
    if (host && (host as Host).user_id !== user.id) return { user, role: 'admin', vehicle: vehicle as Vehicle, host: host as Host };
  }
  try {
    const session = await assertHostVehicle(vehicleId);
    return { user: session.user, role: 'host', vehicle: session.vehicle, host: session.host };
  } catch {
    return null;
  }
}

/** Every car type, in display order. Only for pages and actions that already checked who is asking. */
export async function getCarModels(): Promise<VehicleModel[]> {
  const { data, error } = await createServiceClient().from('vehicle_models').select('*').order('sort_order').order('name');
  if (error) throw new Error('Could not load the car types');
  return (data ?? []) as VehicleModel[];
}

/** A car's photos in display order, the first being the cover. */
export async function getCarPhotos(vehicleId: string): Promise<VehiclePhoto[]> {
  const { data, error } = await createServiceClient()
    .from('vehicle_photos')
    .select('*')
    .eq('vehicle_id', vehicleId)
    .order('sort_order')
    .order('created_at')
    .order('id');
  if (error) throw new Error('Could not load the car photos');
  return (data ?? []) as VehiclePhoto[];
}

/** The active papers of one car: document kind to document id. */
export async function getCarDocuments(vehicleId: string): Promise<Map<string, string>> {
  const { data, error } = await createServiceClient()
    .from('host_documents')
    .select('id, kind')
    .eq('vehicle_id', vehicleId)
    .eq('status', 'active')
    .in('kind', [...CAR_DOCUMENT_KINDS]);
  if (error) throw new Error('Could not load the car papers');
  return new Map((data ?? []).map((row) => [row.kind as string, row.id as string]));
}

/** What stops this car from being listed right now. Read fresh: photos, papers and the settings. */
export async function getCarBlockers(vehicle: Vehicle, model: VehicleModel, host: Pick<Host, 'is_business'>): Promise<ListingBlockers> {
  const [photos, docs, settings] = await Promise.all([getCarPhotos(vehicle.id), getCarDocuments(vehicle.id), getSettings()]);
  return listingBlockers(vehicle, model, photos.length, new Set(docs.keys()), settings.max_vehicle_age_years, new Date(), !host.is_business);
}

const GAP_LABEL = (gap: string): Msg => LISTING_GAP[gap] ?? INVALID_INPUT;

/** Every problem as a message the person can act on. */
export function blockerMessages(blockers: ListingBlockers, model: VehicleModel, maxAgeYears: number): Msg[] {
  const messages: Msg[] = [];
  for (const gap of blockers.missing) messages.push(GAP_LABEL(gap));
  for (const issue of blockers.rate) messages.push(rateIssueMessage(issue, model));
  if (blockers.tooOld) messages.push(tooOldMessage(maxAgeYears));
  return messages;
}

export const tooOldMessage = (maxAgeYears: number): Msg => [
  `Kereta mesti kurang daripada ${maxAgeYears} tahun.`,
  `The car must be less than ${maxAgeYears} years old.`,
];

/** How the car is named in an email: the car type and the registration number. */
export function carName(model: Pick<VehicleModel, 'name'>, vehicle: Pick<Vehicle, 'registration_no'>): string {
  return vehicle.registration_no ? `${model.name} · ${vehicle.registration_no}` : model.name;
}

/** Moves a car's updated_at forward so a decision page opened earlier can no longer be applied. */
export async function touchVehicle(vehicleId: string): Promise<void> {
  await createServiceClient().from('vehicles').update({ updated_at: new Date().toISOString() }).eq('id', vehicleId);
}

export function revalidateCar(vehicleId: string): void {
  revalidatePath('/host');
  revalidatePath(`/host/cars/${vehicleId}`);
  revalidatePath('/admin/listings');
  revalidatePath(`/admin/listings/${vehicleId}`);
  revalidatePath('/admin');
  revalidatePath('/');
  revalidatePath('/cars', 'layout');
}

/** Tells the admin that a car is waiting for review. Never holds back the action when the email cannot be queued. */
export async function notifyListingSubmitted(vehicle: Vehicle, model: VehicleModel, host: Host, at: string): Promise<void> {
  await enqueueEmail({
    dedupeKey: `listing_submitted:${vehicle.id}:${at}`,
    to: 'admin',
    locale: 'ms',
    template: 'admin_listing_submitted',
    data: { name: host.display_name || host.legal_name || '-', car: carName(model, vehicle), vehicle_id: vehicle.id },
  });
}

/**
 * Tells the admin that a host changed the photos or a description of an approved car, which stays as it is (listed
 * or paused): those changes go live without a review. Once per car per hour; an admin's own change is not reported.
 * Never holds back the change when the email cannot be queued.
 */
export async function notifyListingChanged(input: { vehicle: Vehicle; host: Host; by: 'host' | 'admin'; changes: UnreviewedChange[]; at?: Date }): Promise<void> {
  const { vehicle, host, by, changes } = input;
  if (by !== 'host' || changes.length === 0 || !reportsUnreviewedChanges(vehicle.listing_status)) return;
  const { data: model } = await createServiceClient().from('vehicle_models').select('name').eq('id', vehicle.model_id).maybeSingle();
  await enqueueEmail({
    dedupeKey: listingChangedKey(vehicle.id, input.at ?? new Date()),
    to: 'admin',
    locale: 'ms',
    template: 'admin_listing_changed',
    data: { name: host.display_name || host.legal_name || '-', car: carName({ name: model?.name ?? '-' }, vehicle), vehicle_id: vehicle.id, changes },
  });
}

const Text = (max: number) => z.string().trim().max(max);

const BOOKING_MODES = ['instant', 'request'] as const;

const CarFields = z.object({
  model_id: z.string().uuid(),
  registration_no: z.string().trim().toUpperCase().max(20),
  colour: Text(40),
  description_ms: Text(2000),
  description_en: Text(2000),
  area: Text(120),
  address: Text(300),
  postcode: z
    .string()
    .trim()
    .transform((value) => normalisePostcode(value))
    .pipe(z.string().regex(/^(\d{5})?$/)),
  // As long as the settings' instructions, which the business's cars were given when they moved over.
  pickup_instructions_ms: Text(MAX_PICKUP_INSTRUCTIONS),
  pickup_instructions_en: Text(MAX_PICKUP_INSTRUCTIONS),
  prep_buffer_minutes: z.coerce.number().int().min(0).max(2880),
  // Not a reviewed field: it only sets the rule later bookings are made under (see REVIEWED_FIELDS in rules.ts).
  cancellation_preset: z.enum(PRESET_NAMES),
  // Not a reviewed field either: it only sets how later bookings are taken, instantly or by request.
  booking_mode: z.enum(BOOKING_MODES),
  // Admin only: read here so they are checked, but only an admin's save keeps them (see `row` below).
  label: Text(60),
  notes: Text(500),
});

const FIELD_NAMES = [
  'model_id', 'registration_no', 'colour', 'description_ms', 'description_en', 'area', 'address', 'postcode',
  'pickup_instructions_ms', 'pickup_instructions_en', 'prep_buffer_minutes', 'cancellation_preset', 'booking_mode', 'label', 'notes',
] as const;

export const ADDRESS_NOT_FOUND: Msg = ['Alamat kereta tidak dijumpai pada peta', "The car's address could not be found on the map"];
export const DELIVERY_UNAVAILABLE: Msg = ['Penghantaran ke alamat tidak boleh dihidupkan sekarang', 'Address delivery cannot be turned on right now'];

/** The KLIA and address-delivery options of a car, as saved. None of them is a reviewed field. */
type PlaceOptions = Pick<Vehicle, 'klia_enabled' | 'klia_fee_sen' | 'delivery_enabled' | 'delivery_base_fee_sen' | 'delivery_per_km_sen' | 'delivery_max_km'>;

const KLIA_INSTRUCTIONS = ['klia_t1_instructions_ms', 'klia_t1_instructions_en', 'klia_t2_instructions_ms', 'klia_t2_instructions_en'] as const;

/**
 * Set when a car has KLIA on while a meeting-point instruction is empty: the renter's "ready for pickup" email would
 * have no meeting text. Refused for hosts and admins alike, unlike the caps, which only bind hosts.
 */
export function kliaInstructionsIssue(p: Pick<PlaceOptions, 'klia_enabled'>, s: Settings): Msg | null {
  if (!p.klia_enabled || KLIA_INSTRUCTIONS.every((key) => (s[key] ?? '').trim())) return null;
  return [
    'KLIA belum boleh dihidupkan: arahan tempat bertemu di KLIA (T1 dan T2, BM dan English) belum ditetapkan.',
    'KLIA cannot be turned on yet: the KLIA meeting-point instructions (T1 and T2, BM and English) are not set.',
  ];
}

/**
 * What is wrong with a car's place options under the owner's caps. Only what is turned on is checked: a fee kept while
 * an option is off does nothing, and a quote takes the lower of the car's value and the cap anyway.
 */
function placeIssues(p: PlaceOptions, s: Settings): Msg[] {
  const issues: Msg[] = [];
  if (p.klia_enabled) {
    if (p.klia_fee_sen > s.klia_fee_cap_sen) {
      issues.push([`Bayaran KLIA paling tinggi ${formatRM(s.klia_fee_cap_sen)}.`, `The KLIA fee can be at most ${formatRM(s.klia_fee_cap_sen)}.`]);
    }
  }
  if (p.delivery_enabled) {
    if (p.delivery_base_fee_sen > s.delivery_base_fee_cap_sen) {
      issues.push([`Bayaran asas penghantaran paling tinggi ${formatRM(s.delivery_base_fee_cap_sen)}.`, `The delivery base fee can be at most ${formatRM(s.delivery_base_fee_cap_sen)}.`]);
    }
    if (p.delivery_per_km_sen > s.delivery_per_km_cap_sen) {
      issues.push([`Bayaran penghantaran sekilometer paling tinggi ${formatRM(s.delivery_per_km_cap_sen)}.`, `The delivery fee per km can be at most ${formatRM(s.delivery_per_km_cap_sen)}.`]);
    }
    if (p.delivery_max_km < 1 || p.delivery_max_km > s.delivery_max_km_cap) {
      issues.push([`Jarak penghantaran maksimum mesti antara 1 dan ${s.delivery_max_km_cap} km.`, `The maximum delivery distance must be from 1 to ${s.delivery_max_km_cap} km.`]);
    }
  }
  return issues;
}

/** Where the car is, from its address and postcode: coordinates, null when Google finds nothing, or 'unavailable'. */
async function locateCar(address: string, postcode: string): Promise<LatLng | null | 'unavailable'> {
  if (!address) return null;
  if (mapsMode() === 'off') return 'unavailable';
  try {
    return await geocode([address, postcode, 'Malaysia'].filter(Boolean).join(', '));
  } catch (error) {
    if (error instanceof MapsUnavailable) return 'unavailable';
    throw error;
  }
}

/** A blank date is no date; anything else must be a real calendar date. */
function parseDate(input: string): string | null | undefined {
  if (input === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) return undefined;
  return new Date(`${input}T00:00:00Z`).toISOString().slice(0, 10) === input ? input : undefined;
}

export type SaveCarResult = { state: FormState; id?: string; created?: boolean };

/**
 * Creates (status draft) or updates a car from the car form. Used by hosts and, for any car, by admins.
 * A host is held to the price limits of the car type and the age limit; an admin gets a warning instead and
 * the save goes through, and an admin's save never sends a listed car back to review. A host's save never changes
 * the status by itself, except that a listed car goes back to review when what it is, or its papers' dates, changed.
 * The KLIA and address-delivery options are held to the owner's caps the same way (host refused, admin warned) and
 * are never reviewed; KLIA with an empty meeting-point text is refused for an admin too; a car saved with delivery on must be found on the map, for hosts and admins alike.
 */
export async function saveCar(input: {
  form: FormData;
  actor: SessionUser;
  mode: 'host' | 'admin';
  host: Host;
  existing: Vehicle | null;
}): Promise<SaveCarResult> {
  const { form, actor, mode, host, existing } = input;
  const values = echo(form);
  const fail = (error: Msg): SaveCarResult => ({ state: { error, values } });
  if (existing && mode === 'host' && !hostCanEditListing(existing.listing_status)) return fail(SUSPENDED_MESSAGE);

  const parsed = CarFields.safeParse({
    ...Object.fromEntries(FIELD_NAMES.map((name) => [name, str(form, name)])),
    prep_buffer_minutes: str(form, 'prep_buffer_minutes') || '120',
    // A form without the choice keeps the car's rule (a new car starts on moderate).
    cancellation_preset: str(form, 'cancellation_preset') || existing?.cancellation_preset || 'moderate',
    // Likewise, a form without the choice keeps how the car takes bookings (a new car starts instant).
    booking_mode: str(form, 'booking_mode') || existing?.booking_mode || 'instant',
  });
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))].join(', ');
    return fail([`Semak medan ini: ${names}`, `Check these fields: ${names}`]);
  }
  const today = new Date();
  const currentYear = Number(klDateKey(today).slice(0, 4));
  const yearRaw = str(form, 'model_year');
  const year = yearRaw === '' ? null : Number(yearRaw);
  if (year !== null && (!Number.isInteger(year) || year < 1990 || year > currentYear + 1)) {
    return fail(['Semak medan ini: model_year', 'Check these fields: model_year']);
  }
  const dailyRate = parseRM(str(form, 'daily_rate') || '0');
  const deposit = parseRM(str(form, 'deposit') || '0');
  if (dailyRate === null || deposit === null) {
    return fail(['Masukkan harga dan deposit dalam RM, cth. 150 atau 150.50.', 'Enter the price and deposit in RM, for example 150 or 150.50.']);
  }
  // KLIA and address delivery. A blank amount is RM0; an unreadable one is refused, not read as 0.
  const fee = (name: string) => {
    const sen = parseRM(str(form, name) || '0');
    return sen !== null && sen <= 10_000_000 ? sen : null;
  };
  const maxKmRaw = str(form, 'delivery_max_km') || '0';
  const kliaFee = fee('klia_fee');
  const deliveryBaseFee = fee('delivery_base_fee');
  const deliveryPerKm = fee('delivery_per_km');
  const deliveryMaxKm = /^\d{1,3}$/.test(maxKmRaw) && Number(maxKmRaw) <= 300 ? Number(maxKmRaw) : null;
  if (kliaFee === null || deliveryBaseFee === null || deliveryPerKm === null || deliveryMaxKm === null) {
    return fail([
      'Masukkan bayaran KLIA dan penghantaran dalam RM, cth. 50 atau 1.50, dan jarak dalam km nombor bulat (0 hingga 300).',
      'Enter the KLIA and delivery fees in RM, for example 50 or 1.50, and the distance in whole km (0 to 300).',
    ]);
  }
  const places: PlaceOptions = {
    klia_enabled: form.get('klia_enabled') === 'on',
    klia_fee_sen: kliaFee,
    delivery_enabled: form.get('delivery_enabled') === 'on',
    delivery_base_fee_sen: deliveryBaseFee,
    delivery_per_km_sen: deliveryPerKm,
    delivery_max_km: deliveryMaxKm,
  };
  const roadTax = parseDate(str(form, 'road_tax_expiry'));
  const insurance = parseDate(str(form, 'insurance_expiry'));
  if (roadTax === undefined || insurance === undefined) {
    return fail(['Semak tarikh tamat cukai jalan dan insurans.', 'Check the road tax and insurance expiry dates.']);
  }

  const db = createServiceClient();
  const { data: modelRow } = await db.from('vehicle_models').select('*').eq('id', parsed.data.model_id).maybeSingle();
  const model = modelRow as VehicleModel | null;
  // A host picks only from the car types that are shown; a car already on a type keeps it.
  if (!model || (mode === 'host' && model.status === 'hidden' && model.id !== existing?.model_id)) return fail(INVALID_INPUT);

  const settings = await getSettings();
  const warnings: Msg[] = [];
  if (year !== null && !vehicleAgeOk(year, settings.max_vehicle_age_years, today)) {
    if (mode === 'host') return fail(tooOldMessage(settings.max_vehicle_age_years));
    warnings.push(tooOldMessage(settings.max_vehicle_age_years));
  }
  const issues = rateIssues({ daily_rate_sen: dailyRate, deposit_sen: deposit }, model);
  if (issues.length > 0) {
    const messages = issues.map((issue) => rateIssueMessage(issue, model));
    if (mode === 'host') return fail([messages.map((m) => m[0]).join('\n'), messages.map((m) => m[1]).join('\n')]);
    warnings.push(...messages);
  }
  // The place options are held to the owner's caps like the prices: a host is refused, an admin warned.
  // Turning KLIA on while a meeting text is empty is refused for an admin too (see kliaInstructionsIssue).
  const placeMessages = placeIssues(places, settings);
  const kliaEmpty = kliaInstructionsIssue(places, settings);
  if (kliaEmpty) placeMessages.push(kliaEmpty);
  if (placeMessages.length > 0) {
    if (mode === 'host' || kliaEmpty) return fail([placeMessages.map((m) => m[0]).join('\n'), placeMessages.map((m) => m[1]).join('\n')]);
    warnings.push(...placeMessages);
  }

  // The car's variant and internal label belong to the admin: a host's save never reads them.
  const { label, notes, ...hostFields } = parsed.data;

  // Delivery starts from where the car is. It is found again whenever the address or postcode changes, delivery is
  // turned on, or the car has no location yet; a car whose address cannot be found cannot deliver, for anyone.
  let home: LatLng | null = null;
  const needsLocation =
    !existing ||
    existing.home_lat == null ||
    existing.home_lng == null ||
    !existing.delivery_enabled ||
    (existing.address ?? '').trim() !== hostFields.address ||
    (existing.postcode ?? '') !== hostFields.postcode;
  if (places.delivery_enabled && needsLocation) {
    const found = await locateCar(hostFields.address, hostFields.postcode);
    if (found === 'unavailable') return fail(DELIVERY_UNAVAILABLE);
    if (!found) return fail(ADDRESS_NOT_FOUND);
    home = found;
  }

  const row = {
    ...hostFields,
    ...(mode === 'admin' ? { label, notes } : {}),
    model_year: year,
    daily_rate_sen: dailyRate,
    deposit_sen: deposit,
    road_tax_expiry: roadTax,
    insurance_expiry: insurance,
    ...places,
    ...(home ? { home_lat: home.lat, home_lng: home.lng } : {}),
  };
  const now = new Date().toISOString();
  const warn: Msg | undefined = warnings.length
    ? [
        `Disimpan, tetapi perhatian:\n${warnings.map((m) => m[0]).join('\n')}`,
        `Saved, but note:\n${warnings.map((m) => m[1]).join('\n')}`,
      ]
    : undefined;

  if (!existing) {
    const { data: created, error } = await db
      .from('vehicles')
      .insert({ ...row, host_id: host.id, listing_status: 'draft', active: false })
      .select('id')
      .single();
    if (error || !created) return fail(GENERIC_ERROR);
    await audit({ actor, action: 'vehicle.created', entityType: 'vehicle', entityId: created.id, metadata: { host_id: host.id, model_id: row.model_id } });
    revalidateCar(created.id);
    return { state: { ok: ['Kereta ditambah.', 'Car added.'], warn, values }, id: created.id, created: true };
  }

  const reviewNeeded = mode === 'host' && needsReview(existing, row);
  const nextStatus = mode === 'host' ? statusAfterHostChange(existing.listing_status, reviewNeeded) : existing.listing_status;
  const statusChanged = nextStatus !== existing.listing_status;
  let update = db
    .from('vehicles')
    .update({
      ...row,
      updated_at: now,
      ...(statusChanged ? { listing_status: nextStatus, active: nextStatus === 'listed', review_note: null } : {}),
    })
    .eq('id', existing.id)
    // A decision made while the form was open must not be overwritten by this save.
    .eq('listing_status', existing.listing_status);
  if (mode === 'host') update = update.eq('host_id', host.id);
  const { data: updated, error } = await update.select('id');
  if (error) return fail(GENERIC_ERROR);
  if (!updated?.length) return fail(CHANGED);

  const record = existing as unknown as Record<string, unknown>;
  const changed = (Object.keys(row) as (keyof typeof row)[]).filter((key) => String(record[key] ?? '') !== String(row[key] ?? ''));
  await audit({
    actor,
    action: 'vehicle.updated',
    entityType: 'vehicle',
    entityId: existing.id,
    metadata: { changed, ...(statusChanged ? { status: [existing.listing_status, nextStatus] } : {}), by: mode },
  });
  if (statusChanged) await notifyListingSubmitted({ ...existing, ...row }, model, host, now);
  // A car that stays approved shows a new description at once: the admin is told.
  else await notifyListingChanged({ vehicle: { ...existing, ...row }, host, by: mode, changes: descriptionChanges(existing, row) });
  revalidateCar(existing.id);
  return {
    state: {
      ok: statusChanged
        ? ['Disimpan. Perubahan ini perlu disemak semula, jadi kereta tidak dipaparkan sehingga diluluskan.', 'Saved. This change needs a new review, so the car is not shown until it is approved.']
        : ['Kereta disimpan.', 'Car saved.'],
      warn,
      values,
    },
    id: existing.id,
  };
}
