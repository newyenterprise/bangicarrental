import type { CancellationOutcome, CancellationPolicy, CancellationPresetName, CancellationPresets } from './cancellation-rules';
import type { Locale } from './i18n/config';
import type { PlaceKind, Trip } from './trip-rules';

export type ModelStatus = 'hidden' | 'preview' | 'bookable';
export type BookingStatus = 'pending_payment' | 'confirmed' | 'cancelled' | 'expired';
export type PaymentStatus = 'unpaid' | 'processing' | 'paid' | 'partially_refunded' | 'refunded' | 'needs_attention';
export type RentalStatus = 'not_started' | 'picked_up' | 'returned';
export type DepositStatus = 'due' | 'collected' | 'settled' | 'not_required';
export type DriverStatus = 'draft' | 'submitted' | 'approved' | 'correction_requested';
export type DocumentKind = 'identity' | 'licence';
/** What a driver uploads: the identity document, the licence, and the international driving permit (a licence document of variant 'permit'). */
export type DocumentSlot = DocumentKind | 'permit';
export type AgreementStatus = 'pending_signature' | 'signed' | 'superseded';
export type HostStatus = 'applied' | 'approved' | 'rejected' | 'suspended';
export type ListingStatus = 'draft' | 'pending_review' | 'listed' | 'paused' | 'rejected' | 'suspended';
/** How a car is booked: held and paid at once, or requested, answered by the host, then paid. */
export type BookingMode = 'instant' | 'request';
/** Where a request stands; 'not_required' on an instant booking. */
export type ApprovalStatus = 'not_required' | 'pending' | 'accepted' | 'declined' | 'lapsed';

export type Settings = {
  id: 1;
  company_name: string;
  display_name: string;
  contact_phone: string;
  contact_email: string;
  pickup_area: string;
  pickup_instructions_ms: string;
  pickup_instructions_en: string;
  operating_hours_ms: string;
  operating_hours_en: string;
  cancellation_terms_ms: string;
  cancellation_terms_en: string;
  lead_time_hours: number;
  verification_deadline_hours: number;
  hold_minutes: number;
  max_rental_days: number;
  document_retention_days: number;
  email_from: string;
  email_reply_to: string;
  admin_alert_email: string;
  rates_confirmed: boolean;
  deposit_confirmed: boolean;
  /** An admin has saved the renter fee and host commission at least once (a community launch item). */
  fees_confirmed: boolean;
  live_payments_enabled: boolean;
  payment_provider: 'billplz' | 'stripe';
  community_bookings_enabled: boolean;
  host_postcodes: string[];
  /** The renter's service fee, as a percentage of the rental (0 to 30). */
  renter_fee_pct: number;
  /** The commission taken from a host's rental when the host has no rate of its own (0 to 50). */
  host_commission_pct: number;
  /** Hours after the return before a deposit taken online is released (0 to 720). */
  deposit_release_hours: number;
  /** The numbers behind the three cancellation rules a car can have (see cancellation-rules.ts). */
  cancellation_presets: CancellationPresets;
  /** What a host pays, in sen, for cancelling a confirmed booking. */
  host_cancel_penalty_sen: number;
  /** How many host cancellations within `host_cancel_flag_days` flag the host for the admin. */
  host_cancel_flag_count: number;
  host_cancel_flag_days: number;
  /** Minutes after pickup before a renter who has not come can be marked a no-show. */
  no_show_wait_minutes: number;
  /** Hours a host has to answer a request (1 to 72), never later than the lead time before pickup. */
  host_response_hours: number;
  /** Hours a renter has to pay once a request is accepted (1 to 72), never later than the lead time before pickup. */
  payment_window_hours: number;
  host_terms_version: number;
  host_terms_ms: string;
  host_terms_en: string;
  max_vehicle_age_years: number;
  /** The most a car may charge per direction for KLIA, in sen. */
  klia_fee_cap_sen: number;
  /** The most a car may charge for address delivery, per direction: the base fee and the fee per km, in sen. */
  delivery_base_fee_cap_sen: number;
  delivery_per_km_cap_sen: number;
  /** The farthest a car may deliver, in km. */
  delivery_max_km_cap: number;
  /** Where to meet at each KLIA terminal. A host cannot turn KLIA on while any of the four is empty. */
  klia_t1_instructions_ms: string;
  klia_t1_instructions_en: string;
  klia_t2_instructions_ms: string;
  klia_t2_instructions_en: string;
  updated_at: string;
};

export type VehicleModel = {
  id: string;
  slug: string;
  name: string;
  seats: number;
  transmission: 'automatic' | 'manual';
  tagline_ms: string;
  tagline_en: string;
  image_url: string;
  daily_rate_sen: number;
  deposit_sen: number;
  prep_buffer_minutes: number;
  status: ModelStatus;
  sort_order: number;
  min_daily_rate_sen: number | null;
  max_daily_rate_sen: number | null;
  max_deposit_sen: number | null;
};

export type Vehicle = {
  id: string;
  model_id: string;
  host_id: string;
  label: string;
  registration_no: string;
  model_year: number | null;
  colour: string;
  notes: string;
  active: boolean;
  daily_rate_sen: number;
  deposit_sen: number;
  prep_buffer_minutes: number;
  /** The cancellation rule a booking of this car is made under. Not a reviewed field. */
  cancellation_preset: CancellationPresetName;
  booking_mode: BookingMode;
  description_ms: string;
  description_en: string;
  area: string;
  address: string;
  postcode: string;
  pickup_instructions_ms: string;
  pickup_instructions_en: string;
  listing_status: ListingStatus;
  review_note: string | null;
  road_tax_expiry: string | null;
  insurance_expiry: string | null;
  /** KLIA pickup and return, at one fee per direction (the same for T1 and T2). Not a reviewed field. */
  klia_enabled: boolean;
  klia_fee_sen: number;
  /** Delivery to the renter's address: base fee plus fee per km per direction, up to a distance. Not a reviewed field. */
  delivery_enabled: boolean;
  delivery_base_fee_sen: number;
  delivery_per_km_sen: number;
  delivery_max_km: number;
  /** Geocoded from the address and postcode when saved with delivery on. Private, like the address. */
  home_lat: number | null;
  home_lng: number | null;
  created_at: string;
  updated_at: string;
};

export type Host = {
  id: string;
  user_id: string | null;
  is_business: boolean;
  legal_name: string;
  id_number: string;
  display_name: string;
  phone: string;
  address: string;
  postcode: string;
  bank_name: string;
  bank_account_name: string;
  bank_account_no: string;
  commission_pct: number | null;
  status: HostStatus;
  decision_note: string;
  terms_version: number | null;
  terms_accepted_at: string | null;
  decided_at: string | null;
  decided_by: string | null;
  created_at: string;
  updated_at: string;
};

export type VehiclePhoto = {
  id: string;
  vehicle_id: string;
  storage_path: string;
  sort_order: number;
  created_at: string;
};

/** A row of the public_vehicles view: what a visitor may see of a listed car. */
export type PublicVehicle = {
  id: string;
  model_id: string;
  model_name: string;
  model_slug: string;
  seats: number;
  transmission: 'automatic' | 'manual';
  model_year: number | null;
  colour: string;
  description_ms: string;
  description_en: string;
  area: string;
  daily_rate_sen: number;
  deposit_sen: number;
  host_first_name: string;
  cover_photo_path: string | null;
  sort_order: number;
  /** True when the car's host is a resident rather than the business. */
  is_community: boolean;
  /** The car's own place options. A quote applies the lower of each value and the settings' cap. */
  klia_enabled: boolean;
  klia_fee_sen: number;
  delivery_enabled: boolean;
  delivery_base_fee_sen: number;
  delivery_per_km_sen: number;
  delivery_max_km: number;
};

/** A row of the host_bookings view. The phone is only filled in once the booking is confirmed. */
export type HostBooking = {
  id: string;
  reference: string;
  vehicle_id: string;
  starts_at: string;
  ends_at: string;
  status: BookingStatus;
  payment_status: PaymentStatus;
  rental_status: RentalStatus;
  days: number;
  rental_total_sen: number;
  deposit_sen: number;
  customer_name: string;
  customer_phone: string | null;
  /** Confirmed, paid, every driver approved and licensed until the return, agreement signed. */
  ready_for_pickup: boolean;
  handover_refused_at: string | null;
  /** No longer written (always null): the reason is in handover_notes. Kept because a view's columns stay. */
  handover_refused_note: string | null;
  /** The platform's commission on the rental, as quoted. */
  commission_sen: number;
  /** What the host earns from the booking: the rental less the commission, plus any delivery fees. */
  host_earnings_sen: number;
  approval_status: ApprovalStatus;
  /** When an unanswered request lapses. */
  host_respond_by: string | null;
  /** When an accepted request's payment window closes. */
  pay_by: string | null;
  /** Where the car is handed over each way ('host' on every booking made before places existed). */
  pickup_place: PlaceKind;
  return_place: PlaceKind;
  /** The renter's address for an address leg, only once the booking is confirmed (as the phone). */
  pickup_address: string | null;
  return_address: string | null;
  /** The road distance from the car's home location for an address leg, in metres. */
  pickup_distance_m: number | null;
  return_distance_m: number | null;
  /** The delivery fee of each direction, in sen; the host earns it in full. */
  pickup_fee_sen: number;
  return_fee_sen: number;
  /** The arriving flight of a KLIA pickup, and the departing flight of a KLIA return when given. */
  flight_number: string | null;
  flight_arrives_at: string | null;
  return_flight_number: string | null;
};

/** A row of the host_booking_drivers view (added with account-level drivers): no ID number, only the licence tail. */
export type HostBookingDriver = {
  booking_id: string;
  full_name: string;
  is_primary: boolean;
  verified: boolean;
  licence_last4: string;
  /** The country that issued the licence (ISO 3166-1 alpha-2); null for a driver who has not given it yet. */
  licence_country: string | null;
};

export type Quote = {
  model_id: string;
  model_name: string;
  vehicle_id: string;
  host_id: string;
  starts_at: string;
  ends_at: string;
  days: number;
  daily_rate_sen: number;
  rental_total_sen: number;
  deposit_sen: number;
  prep_buffer_minutes: number;
  /** Percentage of the rental charged to the renter as a service fee. */
  service_fee_pct: number;
  service_fee_sen: number;
  /** The host's own rate, or the setting when the host has none. */
  commission_pct: number;
  commission_sen: number;
  /** The rental less the commission, plus any delivery fees. */
  host_earnings_sen: number;
  /** Whether the deposit is charged with the rental online. */
  deposit_online: boolean;
  /** What the renter pays online: rental, service fee, delivery fees and deposit. */
  total_sen: number;
  /** The car's cancellation rule with the settings' numbers at the time of the quote. */
  cancellation_policy: CancellationPolicy;
  /** Whether the car is held and paid at once or requested first. */
  booking_mode: BookingMode;
  /**
   * The trip a quote_trip quote is for, as stored, and its fees per direction and in all. The delivery fees are in
   * total_sen and host_earnings_sen, never in the service fee. Absent from a quote_vehicle quote and from the quote
   * stored on a booking made before places existed.
   */
  trip?: Trip;
  pickup_fee_sen?: number;
  return_fee_sen?: number;
  delivery_fee_sen?: number;
};

export type Booking = {
  id: string;
  reference: string;
  renter_id: string | null;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  locale: Locale;
  source: 'online' | 'manual';
  model_id: string;
  vehicle_id: string;
  host_id: string;
  starts_at: string;
  ends_at: string;
  status: BookingStatus;
  payment_status: PaymentStatus;
  rental_status: RentalStatus;
  deposit_status: DepositStatus;
  attention_reason: string | null;
  days: number;
  daily_rate_sen: number;
  rental_total_sen: number;
  deposit_sen: number;
  /** Percentage of the rental charged to the renter as a service fee. */
  service_fee_pct: number;
  service_fee_sen: number;
  /** The host's own rate, or the setting when the host has none. */
  commission_pct: number;
  commission_sen: number;
  /** The rental less the commission, plus any delivery fees. */
  host_earnings_sen: number;
  /** Whether the deposit is charged with the rental online. */
  deposit_online: boolean;
  /** What the renter pays online: rental, service fee and deposit. */
  total_sen: number;
  /** When an online deposit is returned by itself; set when the return is confirmed without a problem. */
  deposit_release_at: string | null;
  /**
   * An online deposit held back (a problem at the return, the admin's decision, or a failed automatic refund) until
   * the admin releases it. Why is in the hold's audit entry only: the renter reads every column of their booking.
   */
  deposit_hold: boolean;
  quote: Record<string, unknown>;
  /** The cancellation rule the booking was made under; null on a booking made before presets existed. */
  cancellation_policy: CancellationPolicy | null;
  cancelled_by: 'renter' | 'host' | 'admin' | 'no_show' | 'system' | null;
  /** What the cancellation costs each side, stored when it was cancelled; settled once cancellation_settled_at is set. */
  cancellation_outcome: CancellationOutcome | null;
  cancellation_settled_at: string | null;
  refunded_sen: number;
  details_version: number;
  hold_expires_at: string | null;
  approval_status: ApprovalStatus;
  /** When an unanswered request lapses. */
  host_respond_by: string | null;
  /** When an accepted request's payment window closes. */
  pay_by: string | null;
  /** Where the car is handed over each way; 'host' and no fees on a booking made by the old booking functions. */
  pickup_place: PlaceKind;
  return_place: PlaceKind;
  /** For an address leg: the place picked from suggestions and the road distance in metres the fee was worked out from. */
  pickup_address: string | null;
  pickup_place_id: string | null;
  pickup_distance_m: number | null;
  return_address: string | null;
  return_place_id: string | null;
  return_distance_m: number | null;
  /** The delivery fee of each direction, in sen: part of total_sen and of host_earnings_sen. */
  pickup_fee_sen: number;
  return_fee_sen: number;
  /** The arriving flight of a KLIA pickup, and the departing flight of a KLIA return when given. */
  flight_number: string | null;
  flight_arrives_at: string | null;
  return_flight_number: string | null;
  paid_at: string | null;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  /** Set when the host (or an admin) recorded that the car could not be handed over. */
  handover_refused_at: string | null;
  /** No longer written (always null): the renter reads this row, so the reason is in handover_notes. */
  handover_refused_note: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * A driver belongs to a renter's account (owner_id) and is checked once; bookings link
 * drivers through booking_drivers. owner_id is null only for a guest booking's driver
 * whose booking has not been claimed by an account yet.
 */
export type Driver = {
  id: string;
  owner_id: string | null;
  /** The account holder themselves: always on, and the main driver of, their own bookings. */
  is_self: boolean;
  full_name: string;
  id_type: 'mykad' | 'passport';
  id_number: string;
  date_of_birth: string | null;
  phone: string;
  address: string;
  licence_number: string;
  licence_expiry: string | null;
  /** ISO 3166-1 alpha-2; null for a passport driver from before the countries were asked. */
  nationality: string | null;
  /** The country that issued the licence: a licence from outside ASEAN needs an international driving permit. */
  licence_country: string | null;
  /** Set when the reviewing admin waived the permit, with who and why. */
  permit_waived_at: string | null;
  permit_waived_by: string | null;
  permit_waived_reason: string | null;
  status: DriverStatus;
  correction_reason: string | null;
  submitted_at: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
};

/** A driver as linked to one booking; is_primary and linked_at (when the link was made) come from booking_drivers. */
export type BookingDriver = Driver & { is_primary: boolean; linked_at?: string };

export type DocumentRow = {
  id: string;
  driver_id: string;
  kind: DocumentKind;
  /** 'permit' only on a licence document: the international driving permit. */
  variant: 'main' | 'permit';
  storage_path: string;
  mime_type: string;
  size_bytes: number;
  status: 'active' | 'superseded' | 'deleted';
  created_at: string;
};

export type Agreement = {
  id: string;
  booking_id: string;
  version: number;
  template_id: string;
  locale: Locale;
  title: string;
  rendered_body: string;
  details_hash: string;
  status: AgreementStatus;
  signed_at: string | null;
  signer_name: string | null;
  signer_email: string | null;
  signature_path: string | null;
  pdf_path: string | null;
  created_at: string;
};

export type AgreementTemplate = {
  id: string;
  locale: Locale;
  version: number;
  title: string;
  body: string;
  status: 'draft' | 'published' | 'archived';
  published_at: string | null;
  updated_at: string;
};

export type Payment = {
  id: string;
  booking_id: string;
  provider: 'stripe' | 'billplz' | 'manual';
  checkout_session_id: string | null;
  payment_intent_id: string | null;
  amount_sen: number;
  status: 'open' | 'processing' | 'succeeded' | 'failed' | 'expired';
  method: string | null;
  receipt_url: string | null;
  note: string | null;
  livemode: boolean;
  created_at: string;
  paid_at: string | null;
};

/** Which part of the booking's payment a refund returns. */
export type RefundPurpose = 'rental' | 'service_fee' | 'deposit';

export type Refund = {
  id: string;
  booking_id: string;
  payment_id: string;
  purpose: RefundPurpose;
  amount_sen: number;
  reason: string;
  /** A refund by bank transfer stays pending until the admin records the transfer. */
  status: 'pending' | 'succeeded' | 'failed';
  provider_refund_id: string | null;
  failure_reason: string | null;
  /** The bank transfer's reference, for a refund of a Billplz or offline payment. */
  transfer_reference: string | null;
  completed_by: string | null;
  completed_at: string | null;
  created_at: string;
};

export type BookingRequest = {
  id: string;
  booking_id: string;
  kind: 'cancellation' | 'date_change';
  requested_starts_at: string | null;
  requested_ends_at: string | null;
  message: string;
  status: 'pending' | 'approved' | 'declined';
  admin_response: string | null;
  decided_at: string | null;
  created_at: string;
};

/** A pending date change as the host sees it (the host_date_change_requests view): no renter details. */
export type HostDateChangeRequest = Pick<BookingRequest, 'id' | 'booking_id' | 'requested_starts_at' | 'requested_ends_at' | 'message' | 'status' | 'created_at'>;

export type Handover = {
  id: string;
  booking_id: string;
  kind: 'pickup' | 'return';
  mileage_km: number | null;
  fuel_eighths: number | null;
  notes: string;
  recorded_by: string | null;
  recorded_at: string;
  /** Set when the handover is confirmed (at least four photos); only then does the rental status change. */
  completed_at: string | null;
  /** A return the host or admin marked as having a problem (damage, fuel, late...). */
  problem: boolean;
  /** No longer written (always ''): the renter reads this row, so the note is in handover_notes. */
  problem_note: string;
};

export type DepositTransaction = {
  id: string;
  booking_id: string;
  kind: 'collected' | 'deduction' | 'returned';
  amount_sen: number;
  method: string | null;
  reason: string | null;
  /** 'deposit-refund:<refund id>' on a deposit returned by a refund. */
  idempotency_key: string | null;
  recorded_by: string | null;
  created_at: string;
};

/** What a host ledger entry is: an earning, a deposit deduction passed on to the host, a penalty or an adjustment. */
export type LedgerKind = 'earning' | 'deposit_award' | 'penalty' | 'adjustment';

/** One row of host_ledger. A positive amount is owed to the host; a negative one reduces what is owed. */
export type LedgerEntry = {
  id: string;
  host_id: string;
  booking_id: string | null;
  kind: LedgerKind;
  amount_sen: number;
  payable_at: string;
  /** Set once the entry was paid out. */
  payout_id: string | null;
  note: string;
  idempotency_key: string;
  created_by: string | null;
  created_at: string;
};

/** One bank transfer to a host, recorded by the admin. */
export type HostPayout = {
  id: string;
  host_id: string;
  amount_sen: number;
  reference: string;
  note: string | null;
  paid_by: string | null;
  paid_at: string;
};

export type OccupancyRow = {
  id: string;
  vehicle_id: string;
  period: string;
  kind: 'hold' | 'booking' | 'block';
  booking_id: string | null;
  reason: 'personal' | 'maintenance' | 'other' | null;
  note: string;
  expires_at: string | null;
};

export type AuditEntry = {
  id: string;
  actor_id: string | null;
  actor_role: string;
  action: string;
  booking_id: string | null;
  entity_type: string | null;
  entity_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
};

/** Parses a Postgres tstzrange literal such as ["2031-01-01 02:00:00+00","2031-01-02 04:00:00+00"). */
export function parseRange(range: string): { start: Date; end: Date } {
  const toDate = (raw: string) => {
    let value = raw.trim().replace(' ', 'T');
    if (/[+-]\d{2}$/.test(value)) value += ':00';
    return new Date(value);
  };
  const [a, b] = range.replace(/[[\]()"]/g, '').split(',');
  return { start: toDate(a), end: toDate(b) };
}
