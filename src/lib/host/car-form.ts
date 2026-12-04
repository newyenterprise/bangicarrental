import type { Settings, Vehicle, VehicleModel } from '../types';
import { limitsText } from './limits';

/** What the car form shows, as the strings the inputs hold. */
export type CarFormValues = {
  model_id: string;
  registration_no: string;
  model_year: string;
  colour: string;
  description_ms: string;
  description_en: string;
  daily_rate: string;
  deposit: string;
  area: string;
  address: string;
  postcode: string;
  pickup_instructions_ms: string;
  pickup_instructions_en: string;
  prep_buffer_minutes: string;
  cancellation_preset: string;
  booking_mode: string;
  road_tax_expiry: string;
  insurance_expiry: string;
  /** Checkboxes: 'on' or ''. */
  klia_enabled: string;
  klia_fee: string;
  delivery_enabled: string;
  delivery_base_fee: string;
  delivery_per_km: string;
  delivery_max_km: string;
  /** Admin only. */
  label: string;
  notes: string;
};

const rm = (sen: number) => (sen > 0 ? (sen / 100).toFixed(2) : '');

/** The form values of a car, or the empty form (the first car type) for a new one. */
export function carFormValues(vehicle: Vehicle | null, firstModelId: string): CarFormValues {
  return {
    model_id: vehicle?.model_id ?? firstModelId,
    registration_no: vehicle?.registration_no ?? '',
    model_year: vehicle?.model_year ? String(vehicle.model_year) : '',
    colour: vehicle?.colour ?? '',
    description_ms: vehicle?.description_ms ?? '',
    description_en: vehicle?.description_en ?? '',
    daily_rate: rm(vehicle?.daily_rate_sen ?? 0),
    deposit: rm(vehicle?.deposit_sen ?? 0),
    area: vehicle?.area ?? '',
    address: vehicle?.address ?? '',
    postcode: vehicle?.postcode ?? '',
    pickup_instructions_ms: vehicle?.pickup_instructions_ms ?? '',
    pickup_instructions_en: vehicle?.pickup_instructions_en ?? '',
    prep_buffer_minutes: String(vehicle?.prep_buffer_minutes ?? 120),
    cancellation_preset: vehicle?.cancellation_preset ?? 'moderate',
    booking_mode: vehicle?.booking_mode ?? 'instant',
    road_tax_expiry: vehicle?.road_tax_expiry ?? '',
    insurance_expiry: vehicle?.insurance_expiry ?? '',
    klia_enabled: vehicle?.klia_enabled ? 'on' : '',
    klia_fee: rm(vehicle?.klia_fee_sen ?? 0),
    delivery_enabled: vehicle?.delivery_enabled ? 'on' : '',
    delivery_base_fee: rm(vehicle?.delivery_base_fee_sen ?? 0),
    delivery_per_km: rm(vehicle?.delivery_per_km_sen ?? 0),
    delivery_max_km: vehicle?.delivery_max_km ? String(vehicle.delivery_max_km) : '',
    label: vehicle?.label ?? '',
    notes: vehicle?.notes ?? '',
  };
}

/**
 * The car types to choose from, each with its price limits. A host does not see hidden types, except the one
 * their car is already on; an admin sees all.
 */
export function carModelOptions(
  models: VehicleModel[],
  L: (ms: string, en: string) => string,
  opts: { admin: boolean; currentModelId?: string },
): { id: string; label: string }[] {
  return models
    .filter((m) => opts.admin || m.status !== 'hidden' || m.id === opts.currentModelId)
    .map((m) => ({ id: m.id, label: `${m.name} (${limitsText(m, L)})` }));
}

/** The owner's caps on the place options, shown beside the fields of the car form. */
export type PlaceCaps = { kliaFeeSen: number; deliveryBaseFeeSen: number; deliveryPerKmSen: number; deliveryMaxKm: number };

export const placeCaps = (s: Pick<Settings, 'klia_fee_cap_sen' | 'delivery_base_fee_cap_sen' | 'delivery_per_km_cap_sen' | 'delivery_max_km_cap'>): PlaceCaps => ({
  kliaFeeSen: s.klia_fee_cap_sen,
  deliveryBaseFeeSen: s.delivery_base_fee_cap_sen,
  deliveryPerKmSen: s.delivery_per_km_cap_sen,
  deliveryMaxKm: s.delivery_max_km_cap,
});
