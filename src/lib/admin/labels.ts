import type { Msg } from './form';

/** Bilingual admin labels for each separate status dimension. */
export const BOOKING_STATUS: Record<string, Msg> = {
  pending_payment: ['Menunggu bayaran', 'Awaiting payment'],
  confirmed: ['Disahkan', 'Confirmed'],
  cancelled: ['Dibatalkan', 'Cancelled'],
  expired: ['Tamat tempoh', 'Expired'],
  // A request-first booking, until it is confirmed (see bookingStatusKey in lib/booking-state.ts).
  request_waiting: ['Permintaan: menunggu jawapan hos', 'Request: waiting for the host'],
  request_accepted: ['Diterima: menunggu bayaran', 'Accepted: awaiting payment'],
  request_processing: ['Diterima: bayaran sedang diproses', 'Accepted: payment processing'],
  request_declined: ['Permintaan ditolak', 'Request declined'],
  request_lapsed: ['Permintaan tamat: tiada jawapan', 'Request lapsed: no answer'],
  request_unpaid: ['Diterima, tidak dibayar dalam masa', 'Accepted, not paid in time'],
};

export const PAYMENT_STATUS: Record<string, Msg> = {
  unpaid: ['Belum dibayar', 'Unpaid'],
  processing: ['Sedang diproses', 'Processing'],
  paid: ['Dibayar', 'Paid'],
  partially_refunded: ['Sebahagian dipulangkan', 'Partially refunded'],
  refunded: ['Dipulangkan', 'Refunded'],
  needs_attention: ['Perlu perhatian', 'Needs attention'],
};

export const RENTAL_STATUS: Record<string, Msg> = {
  not_started: ['Belum diambil', 'Not picked up'],
  picked_up: ['Sedang disewa', 'On rental'],
  returned: ['Dipulangkan', 'Returned'],
};

export const DEPOSIT_STATUS: Record<string, Msg> = {
  due: ['Perlu dikutip semasa serahan', 'Due at handover'],
  collected: ['Dipegang', 'Held'],
  settled: ['Diselesaikan', 'Settled'],
  not_required: ['Tidak diperlukan', 'Not required'],
};

export const DRIVER_STATUS: Record<string, Msg> = {
  draft: ['Belum dihantar', 'Not submitted'],
  submitted: ['Menunggu semakan', 'Awaiting review'],
  approved: ['Diluluskan', 'Approved'],
  correction_requested: ['Pembetulan diminta', 'Correction requested'],
};

export const HOST_STATUS: Record<string, Msg> = {
  applied: ['Menunggu keputusan', 'Awaiting decision'],
  approved: ['Diluluskan', 'Approved'],
  rejected: ['Ditolak', 'Rejected'],
  suspended: ['Digantung', 'Suspended'],
};

export const LISTING_STATUS: Record<string, Msg> = {
  draft: ['Draf', 'Draft'],
  pending_review: ['Menunggu semakan', 'Waiting for review'],
  listed: ['Disenaraikan', 'Listed'],
  paused: ['Dijeda', 'Paused'],
  rejected: ['Ditolak', 'Rejected'],
  suspended: ['Digantung', 'Suspended'],
};

/** What a car still needs before it can be sent for review or listed. */
export const LISTING_GAP: Record<string, Msg> = {
  registration: ['Masukkan no. pendaftaran.', 'Enter the registration number.'],
  year: ['Masukkan tahun kereta.', 'Enter the year of the car.'],
  rate: ['Tetapkan harga harian.', 'Set the daily price.'],
  area: ['Masukkan kawasan (dipaparkan kepada umum).', 'Enter the area (shown to the public).'],
  address: ['Masukkan alamat ambil kereta (peribadi).', 'Enter the pickup address (private).'],
  photos: ['Muat naik sekurang-kurangnya 3 gambar.', 'Upload at least 3 photos.'],
  grant: ['Muat naik geran kereta.', 'Upload the car grant.'],
  road_tax: ['Muat naik cukai jalan.', 'Upload the road tax.'],
  insurance: ['Muat naik insurans.', 'Upload the insurance.'],
  road_tax_expiry: ['Masukkan tarikh tamat cukai jalan.', 'Enter the road tax expiry date.'],
  insurance_expiry: ['Masukkan tarikh tamat insurans.', 'Enter the insurance expiry date.'],
};

export const HOST_DOCUMENT_KIND: Record<string, Msg> = {
  mykad: ['MyKad', 'MyKad'],
  address_proof: ['Bukti alamat', 'Proof of address'],
  grant: ['Geran kereta', 'Car grant'],
  road_tax: ['Cukai jalan', 'Road tax'],
  insurance: ['Insurans', 'Insurance'],
};

export const AGREEMENT_STATUS: Record<string, Msg> = {
  pending_signature: ['Menunggu tandatangan', 'Awaiting signature'],
  signed: ['Ditandatangani', 'Signed'],
  superseded: ['Digantikan', 'Superseded'],
};

export const REFUND_STATUS: Record<string, Msg> = {
  pending: ['Sedang diproses', 'Pending'],
  succeeded: ['Berjaya', 'Succeeded'],
  failed: ['Gagal', 'Failed'],
};

/** What a refund returns: one part of the booking's payment. */
export const REFUND_PURPOSE: Record<string, Msg> = {
  rental: ['Sewa', 'Rental'],
  service_fee: ['Caj perkhidmatan', 'Service fee'],
  deposit: ['Deposit', 'Deposit'],
};

/** A rental refund of a booking with delivery fees: they are refunded under the rental purpose, with the rental. */
export const RENTAL_AND_DELIVERY: Msg = ['Sewa dan penghantaran', 'Rental and delivery'];

/** The label of a refund's purpose on a booking: the rental one names the delivery fees when the booking has any. */
export function refundPurposeLabel(purpose: string, booking: { pickup_fee_sen: number; return_fee_sen: number }): Msg {
  if (purpose === 'rental' && booking.pickup_fee_sen + booking.return_fee_sen > 0) return RENTAL_AND_DELIVERY;
  return REFUND_PURPOSE[purpose] ?? REFUND_PURPOSE.rental;
}

export const REQUEST_STATUS: Record<string, Msg> = {
  pending: ['Menunggu keputusan', 'Awaiting decision'],
  approved: ['Diluluskan', 'Approved'],
  declined: ['Ditolak', 'Declined'],
};

export const REQUEST_KIND: Record<string, Msg> = {
  cancellation: ['Pembatalan', 'Cancellation'],
  date_change: ['Tukar tarikh', 'Date change'],
};

export const DEPOSIT_KIND: Record<string, Msg> = {
  collected: ['Dikutip', 'Collected'],
  deduction: ['Potongan', 'Deduction'],
  returned: ['Dipulangkan', 'Returned'],
};

/** What a host ledger entry is, for the admin's payouts page and the host's earnings page. */
export const LEDGER_KIND: Record<string, Msg> = {
  earning: ['Pendapatan sewa', 'Rental earnings'],
  deposit_award: ['Daripada potongan deposit', 'From a deposit deduction'],
  penalty: ['Penalti', 'Penalty'],
  adjustment: ['Pelarasan', 'Adjustment'],
};

export const BLOCK_REASON: Record<string, Msg> = {
  personal: ['Kegunaan peribadi', 'Personal use'],
  maintenance: ['Penyelenggaraan', 'Maintenance'],
  other: ['Lain-lain', 'Other'],
};

export const DOCUMENT_KIND: Record<string, Msg> = {
  identity: ['MyKad / pasport', 'MyKad / passport'],
  licence: ['Lesen memandu', 'Driving licence'],
  permit: ['Permit memandu antarabangsa', 'International driving permit'],
};

export const ATTENTION_REASON: Record<string, Msg> = {
  late_payment_unit_taken: ['Bayaran lewat: kereta sudah diambil tempahan lain. Perlu bayaran balik.', 'Late payment: the car was taken by another booking. A refund is needed.'],
  paid_after_cancellation: ['Bayaran diterima selepas tempahan dibatalkan. Perlu bayaran balik.', 'Payment arrived after the booking was cancelled. A refund is needed.'],
  amount_mismatch: ['Jumlah dibayar tidak sama dengan jumlah sewa. Semak di Stripe.', 'The amount paid differs from the rental total. Check in Stripe.'],
  request_not_accepted: [
    'Bayaran diterima untuk permintaan yang tidak diterima oleh hos (belum dijawab, ditolak atau tamat). Tempahan tidak disahkan dan tarikh dilepaskan. Perlu bayaran balik.',
    'A payment arrived for a request the host had not accepted (unanswered, declined or lapsed). The booking is not confirmed and its dates were released. A refund is needed.',
  ],
};

export function tagClass(status: string): string {
  if (['paid', 'confirmed', 'approved', 'listed', 'signed', 'succeeded', 'settled', 'returned', 'collected'].includes(status)) return 'tag tag-live';
  if (['needs_attention', 'failed', 'correction_requested', 'cancelled', 'declined', 'rejected', 'suspended'].includes(status)) return 'tag tag-danger';
  if (['processing', 'pending', 'pending_review', 'submitted', 'pending_signature', 'pending_payment', 'due', 'picked_up', 'partially_refunded', 'request_waiting', 'request_accepted', 'request_processing'].includes(status)) return 'tag tag-warn';
  return 'tag';
}

export const FUEL_OPTIONS = Array.from({ length: 9 }, (_, i) => ({ value: String(i), label: i === 0 ? 'E (0/8)' : i === 8 ? 'F (8/8)' : `${i}/8` }));
