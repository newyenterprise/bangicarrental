'use client';

import { AdminForm } from '@/components/admin/AdminForm';
import type { Field, FormState } from '@/lib/admin/form';
import type { CarFormValues, PlaceCaps } from '@/lib/host/car-form';
import { useL } from '@/lib/i18n/client';
import { formatRM } from '@/lib/money';

/**
 * The car form, used by hosts and by admins (any car, including the business's). The action decides what the
 * person may do; `models` carries each car type's price limits in its label so the limit is visible while choosing.
 */
export function CarForm({
  action,
  hidden,
  models,
  initial,
  caps,
  submitLabel,
  strict = true,
  admin = false,
}: {
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  /** Carries vehicle_id when changing an existing car. */
  hidden?: Record<string, string>;
  models: { id: string; label: string }[];
  initial: CarFormValues;
  /** The owner's caps on the KLIA and delivery fees, shown in the hints. */
  caps: PlaceCaps;
  submitLabel: string;
  /** Hosts must fill in the details of the car. An admin may save a partial car (the business's older cars have gaps). */
  strict?: boolean;
  /** Adds the admin-only fields: the internal label and the variant. Hosts neither see nor set them. */
  admin?: boolean;
}) {
  const L = useL();
  const need = (required: boolean) => required && strict;
  const fields: Field[] = [
    { name: 'model_id', label: L('Jenis kereta', 'Car type'), type: 'select', required: true, defaultValue: initial.model_id, options: models.map((m) => ({ value: m.id, label: m.label })), hint: L('Had harga jenis ini ditunjukkan dalam senarai.', 'The price limits of each type are shown in the list.') },
    { name: 'registration_no', label: L('No. pendaftaran', 'Registration number'), required: need(true), defaultValue: initial.registration_no, hint: L('Peribadi. Tidak dipaparkan kepada pengunjung.', 'Private. Never shown to visitors.') },
    { name: 'model_year', label: L('Tahun kereta', 'Car year'), type: 'number', required: need(true), min: 1990, max: 2100, inputMode: 'numeric', defaultValue: initial.model_year },
    { name: 'colour', label: L('Warna', 'Colour'), defaultValue: initial.colour },
    { name: 'daily_rate', label: L('Harga sehari (RM)', 'Price per day (RM)'), required: need(true), inputMode: 'decimal', defaultValue: initial.daily_rate },
    { name: 'deposit', label: L('Deposit (RM)', 'Deposit (RM)'), inputMode: 'decimal', defaultValue: initial.deposit },
    { name: 'description_ms', label: L('Keterangan (BM)', 'Description (BM)'), type: 'textarea', rows: 3, defaultValue: initial.description_ms },
    { name: 'description_en', label: L('Keterangan (English)', 'Description (English)'), type: 'textarea', rows: 3, defaultValue: initial.description_en },
    { name: 'area', label: L('Kawasan (dipaparkan kepada umum)', 'Area (shown to the public)'), required: need(true), defaultValue: initial.area, placeholder: 'Seksyen 9, Bandar Baru Bangi' },
    { name: 'address', label: L('Alamat ambil kereta', 'Pickup address'), type: 'textarea', rows: 2, required: need(true), defaultValue: initial.address, hint: L('Peribadi. Penyewa hanya melihatnya apabila kereta sedia diambil.', 'Private. The renter only sees it once the car is ready for pickup.') },
    { name: 'postcode', label: L('Poskod', 'Postcode'), inputMode: 'numeric', defaultValue: initial.postcode },
    { name: 'pickup_instructions_ms', label: L('Arahan ambil kereta (BM)', 'Pickup instructions (BM)'), type: 'textarea', rows: 2, defaultValue: initial.pickup_instructions_ms },
    { name: 'pickup_instructions_en', label: L('Arahan ambil kereta (English)', 'Pickup instructions (English)'), type: 'textarea', rows: 2, defaultValue: initial.pickup_instructions_en },
    { name: 'prep_buffer_minutes', label: L('Masa bersedia antara tempahan (minit)', 'Preparation time between bookings (minutes)'), type: 'number', min: 0, max: 2880, inputMode: 'numeric', defaultValue: initial.prep_buffer_minutes },
    {
      name: 'cancellation_preset',
      label: L('Peraturan pembatalan', 'Cancellation rule'),
      type: 'select',
      required: true,
      defaultValue: initial.cancellation_preset,
      options: [
        { value: 'flexible', label: L('Fleksibel', 'Flexible') },
        { value: 'moderate', label: L('Sederhana', 'Moderate') },
        { value: 'strict', label: L('Tegas', 'Strict') },
      ],
      hint: L('Penyewa melihat peraturan ini sebelum membayar. Perubahan hanya terpakai pada tempahan yang dibuat selepas ini; setiap tempahan menyimpan peraturannya sendiri.', 'Renters see this rule before they pay. A change applies only to bookings made afterwards; each booking keeps its own rule.'),
    },
    {
      name: 'booking_mode',
      label: L('Cara tempahan', 'How bookings are taken'),
      type: 'select',
      required: true,
      defaultValue: initial.booking_mode,
      options: [
        { value: 'instant', label: L('Terus: penyewa membayar dan tempahan disahkan serta-merta', 'Instant: the renter pays and the booking is confirmed at once') },
        { value: 'request', label: L('Minta dahulu: anda terima atau tolak setiap permintaan sebelum penyewa membayar', 'Request first: you accept or decline each request before the renter pays') },
      ],
      hint: L(
        'Dengan minta dahulu, anda perlu menjawab setiap permintaan dalam masa yang ditetapkan; tanpa jawapan, permintaan tamat. Perubahan hanya terpakai pada tempahan baharu.',
        'With request first, you must answer each request within the time set; with no answer, the request ends. A change applies to new bookings only.',
      ),
    },
    {
      name: 'klia_enabled',
      label: L('Tawarkan ambil dan pulang di KLIA (T1 dan T2)', 'Offer pickup and return at KLIA (T1 and T2)'),
      type: 'checkbox',
      defaultValue: initial.klia_enabled,
      hint: L('Penyewa memilih tempat ambil dan pulang secara berasingan. Tempat anda sentiasa ditawarkan dan percuma.', 'The renter picks the pickup and return places separately. Your own place is always offered, free.'),
    },
    { name: 'klia_fee', label: L('Bayaran KLIA sehala (RM)', 'KLIA fee each way (RM)'), inputMode: 'decimal', defaultValue: initial.klia_fee, hint: L(`Sama untuk T1 dan T2. Paling tinggi ${formatRM(caps.kliaFeeSen)}.`, `The same for T1 and T2. At most ${formatRM(caps.kliaFeeSen)}.`) },
    {
      name: 'delivery_enabled',
      label: L('Tawarkan penghantaran ke alamat penyewa', "Offer delivery to the renter's address"),
      type: 'checkbox',
      defaultValue: initial.delivery_enabled,
      hint: L('Jarak dikira dari alamat ambil kereta di atas, yang mesti dijumpai pada peta.', 'The distance is worked out from the pickup address above, which must be found on the map.'),
    },
    { name: 'delivery_base_fee', label: L('Bayaran asas penghantaran sehala (RM)', 'Delivery base fee each way (RM)'), inputMode: 'decimal', defaultValue: initial.delivery_base_fee, hint: L(`Paling tinggi ${formatRM(caps.deliveryBaseFeeSen)}.`, `At most ${formatRM(caps.deliveryBaseFeeSen)}.`) },
    { name: 'delivery_per_km', label: L('Bayaran penghantaran sekilometer (RM)', 'Delivery fee per km (RM)'), inputMode: 'decimal', defaultValue: initial.delivery_per_km, hint: L(`Paling tinggi ${formatRM(caps.deliveryPerKmSen)}. Dikira atas jarak jalan raya, dibundarkan ke km penuh berikutnya.`, `At most ${formatRM(caps.deliveryPerKmSen)}. Charged on the road distance, rounded up to the next whole km.`) },
    { name: 'delivery_max_km', label: L('Jarak penghantaran maksimum (km)', 'Maximum delivery distance (km)'), type: 'number', min: 0, max: 300, inputMode: 'numeric', defaultValue: initial.delivery_max_km, hint: L(`1 hingga ${caps.deliveryMaxKm} km.`, `1 to ${caps.deliveryMaxKm} km.`) },
    { name: 'road_tax_expiry', label: L('Cukai jalan tamat pada', 'Road tax expires on'), type: 'date', required: need(true), defaultValue: initial.road_tax_expiry },
    { name: 'insurance_expiry', label: L('Insurans tamat pada', 'Insurance expires on'), type: 'date', required: need(true), defaultValue: initial.insurance_expiry },
  ];
  if (admin) {
    fields.push(
      { name: 'label', label: L('Label dalaman', 'Internal label'), defaultValue: initial.label, placeholder: 'Serena 1', hint: L('Membezakan kereta dalam kalendar dan tempahan admin.', 'Tells cars apart in the admin calendar and bookings.') },
      { name: 'notes', label: L('Varian / nota dalaman', 'Variant / internal notes'), type: 'textarea', rows: 2, defaultValue: initial.notes, hint: L('Varian dipaparkan dalam perjanjian. Tidak dipaparkan di laman awam.', 'The variant appears in the agreement. Never shown on the public site.') },
    );
  }
  return <AdminForm action={action} hidden={{ ...hidden, form_id: 'car-' }} fields={fields} submitLabel={submitLabel} />;
}
