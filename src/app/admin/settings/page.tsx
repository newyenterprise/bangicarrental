import Link from 'next/link';
import { AdminForm } from '@/components/admin/AdminForm';
import type { Field } from '@/lib/admin/form';
import { PageTitle, Row, Section } from '@/components/admin/ui';
import { requireAdmin } from '@/lib/auth';
import { DEFAULT_PRESETS, MAX_TIERS, PRESET_NAMES, presetFieldValues, validatePresets } from '@/lib/cancellation-rules';
import { getLocale, pick } from '@/lib/i18n/server';
import { placesAgreementGaps } from '@/lib/launch';
import { mapsMode } from '@/lib/maps';
import { getLaunchStatus, getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';
import { saveHostSettingsAction, savePlacesSettingsAction, saveSettingsAction, setLivePaymentsAction } from './actions';

export default async function AdminSettingsPage() {
  await requireAdmin('/admin/settings');
  const L = pick(await getLocale());
  const [settings, launch, failed, pending, published] = await Promise.all([
    getSettings(),
    getLaunchStatus(),
    createServiceClient().from('email_outbox').select('id', { count: 'exact', head: true }).eq('status', 'failed'),
    createServiceClient().from('email_outbox').select('id', { count: 'exact', head: true }).in('status', ['pending', 'sending']),
    createServiceClient().from('agreement_templates').select('locale, version, body, status').eq('status', 'published'),
  ]);
  // KLIA and address delivery are offered only while the agreement in force names the places (placesAgreementReady).
  const placeGaps = placesAgreementGaps((published.data ?? []) as { locale: string; version: number; body: string; status: string }[]);

  // Presence only. Secret values are never read into the page.
  const has = (name: string) => !!process.env[name];
  const yes = <span className="tag tag-live">{L('Dipasang', 'Set')}</span>;
  const no = <span className="tag tag-danger">{L('Tiada', 'Missing')}</span>;
  const mode = launch.paymentMode;
  const maps = mapsMode();
  const rm = (sen: number) => (sen / 100).toFixed(2);

  // The three cancellation rules, one row per tier. A blank row is no tier.
  const presetValues = presetFieldValues(validatePresets(settings.cancellation_presets) ?? DEFAULT_PRESETS);
  const presetNames = { flexible: L('Fleksibel', 'Flexible'), moderate: L('Sederhana', 'Moderate'), strict: L('Tegas', 'Strict') };
  const presetFields: Field[] = PRESET_NAMES.flatMap((name) => [
    ...Array.from({ length: MAX_TIERS }, (_, i) => i + 1).flatMap((n): Field[] => [
      { name: `${name}_hours_${n}`, label: L(`${presetNames[name]}, tahap ${n}: jam sebelum ambil`, `${presetNames[name]}, tier ${n}: hours before pickup`), type: 'number', min: 1, max: 720, inputMode: 'numeric', defaultValue: presetValues[`${name}_hours_${n}`], ...(n === 1 ? { hint: L('Bayaran balik di bawah diberi jika dibatalkan sekurang-kurangnya sekian jam sebelum ambil. Kosongkan baris untuk tiada tahap. Tahap kedua mesti lebih singkat dan tidak lebih tinggi daripada yang pertama.', 'The refund below is given when the cancellation is at least this many hours before pickup. Leave a row blank for no tier. The second tier must be shorter and no higher than the first.') } : {}) },
      { name: `${name}_pct_${n}`, label: L(`${presetNames[name]}, tahap ${n}: bayaran balik (%)`, `${presetNames[name]}, tier ${n}: refund (%)`), type: 'number', min: 0, max: 100, inputMode: 'numeric', defaultValue: presetValues[`${name}_pct_${n}`] },
    ]),
    { name: `${name}_after`, label: L(`${presetNames[name]}: bayaran balik selepas tahap terakhir (%)`, `${presetNames[name]}: refund after the last tier (%)`), type: 'number', required: true, min: 0, max: 100, inputMode: 'numeric', defaultValue: presetValues[`${name}_after`] },
  ]);

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={L('Tetapan', 'Settings')} />

      <Section id="checklist" title={L('Senarai semak pelancaran', 'Launch checklist')} aside={<span className={launch.complete ? 'tag tag-live' : 'tag tag-warn'}>{launch.items.filter((i) => i.done).length}/{launch.items.length}</span>}>
        <ul>
          {launch.items.map((item) => (
            <li key={item.key}>
              <Link href={item.href} className="flex min-h-11 items-center gap-3 border-b border-line-soft py-2">
                <span className={item.done ? 'tag tag-live' : 'tag tag-warn'} aria-hidden>{item.done ? '✓' : '•'}</span>
                <span className={item.done ? 'text-muted' : 'font-semibold'}>{L(item.ms, item.en)}</span>
                <span className="sr-only">{item.done ? L('selesai', 'done') : L('belum', 'to do')}</span>
              </Link>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-sm font-semibold">{L('Sebelum membuka tempahan komuniti:', 'Before opening community bookings:')}</p>
        <ul>
          {launch.communityItems.map((item) => (
            <li key={item.key}>
              <Link href={item.href} className="flex min-h-11 items-center gap-3 border-b border-line-soft py-2">
                <span className={item.done ? 'tag tag-live' : 'tag tag-warn'} aria-hidden>{item.done ? '✓' : '•'}</span>
                <span className={item.done ? 'text-muted' : 'font-semibold'}>{L(item.ms, item.en)}</span>
                <span className="sr-only">{item.done ? L('selesai', 'done') : L('belum', 'to do')}</span>
              </Link>
            </li>
          ))}
        </ul>
      </Section>

      <Section id="live" title={L('Bayaran sebenar', 'Live payments')} aside={<span className={settings.live_payments_enabled ? 'tag tag-live' : 'tag'}>{settings.live_payments_enabled ? L('Dihidupkan', 'Enabled') : L('Dimatikan', 'Disabled')}</span>}>
        <p className="text-sm leading-relaxed">
          {mode === 'test'
            ? L('Kunci Stripe ujian dipasang: laman boleh ditempah dengan bayaran simulasi untuk latihan. Tiada wang sebenar bergerak.', 'Test Stripe keys are installed: the site can be booked with simulated payments for rehearsal. No real money moves.')
            : mode === 'live'
              ? L('Kunci Stripe live dipasang. Tempahan awam hanya dibuka apabila senarai semak lengkap DAN suis ini dihidupkan.', 'Live Stripe keys are installed. Public bookings only open when the checklist is complete AND this switch is on.')
              : L('Kunci Stripe belum dipasang. Tempahan awam ditutup.', 'Stripe keys are not installed. Public bookings are closed.')}
        </p>
        <div className="mt-3">
          {settings.live_payments_enabled ? (
            <AdminForm
              action={setLivePaymentsAction}
              hidden={{ enable: 'false', form_id: 'live-off-' }}
              fields={[]}
              danger
              submitLabel={L('Matikan bayaran sebenar', 'Disable live payments')}
              confirm={L('Matikan bayaran sebenar? Pelanggan tidak boleh menempah dalam mod live sehingga dihidupkan semula.', 'Disable live payments? Customers cannot book in live mode until it is enabled again.')}
            />
          ) : (
            <AdminForm
              action={setLivePaymentsAction}
              hidden={{ enable: 'true', form_id: 'live-on-' }}
              fields={[]}
              submitLabel={L('Hidupkan bayaran sebenar', 'Enable live payments')}
              confirm={L('Hidupkan bayaran sebenar? Pelanggan akan dicaj wang sebenar. Pastikan kadar, deposit, arahan ambil, terma pembatalan dan perjanjian adalah muktamad.', 'Enable live payments? Customers will be charged real money. Make sure the rates, deposit, pickup instructions, cancellation terms and agreement are final.')}
            />
          )}
        </div>
      </Section>

      <Section id="business" title={L('Tetapan perniagaan', 'Business settings')}>
        <p className="field-hint mb-3">
          {L('Arahan ambil setiap kereta syarikat disunting pada kereta itu di ', "Each of the business's cars has its own pickup instructions, edited on the car in ")}
          <Link href="/admin/listings" className="underline">{L('Admin > Senarai', 'Admin > Listings')}</Link>
          {L('. Nama di bawah juga dikemas kini pada hos perniagaan.', '. The names below are also saved on the business host.')}
        </p>
        <AdminForm
          action={saveSettingsAction}
          hidden={{ form_id: 'settings-' }}
          submitLabel={L('Simpan tetapan', 'Save settings')}
          fields={[
            { name: 'company_name', label: L('Nama syarikat berdaftar', 'Registered company name'), defaultValue: settings.company_name, hint: L('Nama sah hos perniagaan: pihak yang dinamakan dalam perjanjian bagi kereta syarikat. Jika kosong, nama paparan digunakan.', "The business host's legal name: the party named in the agreement for the business's cars. When empty, the display name is used.") },
            { name: 'display_name', label: L('Nama paparan', 'Display name'), required: true, defaultValue: settings.display_name, hint: L('Nama laman ini, dan nama hos yang dipaparkan pada kereta syarikat.', "The site's name, and the host name shown on the business's cars.") },
            { name: 'contact_phone', label: L('Telefon untuk pelanggan', 'Customer contact phone'), type: 'tel', inputMode: 'tel', defaultValue: settings.contact_phone },
            { name: 'contact_email', label: L('Emel untuk pelanggan', 'Customer contact email'), type: 'email', inputMode: 'email', defaultValue: settings.contact_email },
            { name: 'pickup_area', label: L('Kawasan ambil (dipaparkan kepada umum)', 'Pickup area (shown publicly)'), required: true, defaultValue: settings.pickup_area },
            { name: 'pickup_instructions_ms', label: L('Arahan ambil lalai untuk kereta syarikat (BM) — peribadi', "Default pickup instructions for the business's cars (BM) — private"), type: 'textarea', rows: 4, defaultValue: settings.pickup_instructions_ms, hint: L('Digunakan hanya untuk kereta syarikat yang tiada arahan sendiri, dan hanya dipaparkan kepada penyewa yang sedia untuk ambil kereta. Kereta hos komuniti tidak pernah menggunakannya. Arahan setiap kereta disunting di Admin > Senarai.', "Used only for the business's cars that have no instructions of their own, and only shown to renters who are ready for pickup. Community hosts' cars never use it. Each car's own instructions are edited in Admin > Listings.") },
            { name: 'pickup_instructions_en', label: L('Arahan ambil lalai untuk kereta syarikat (English) — peribadi', "Default pickup instructions for the business's cars (English) — private"), type: 'textarea', rows: 4, defaultValue: settings.pickup_instructions_en },
            { name: 'operating_hours_ms', label: L('Waktu operasi (BM)', 'Operating hours (BM)'), type: 'textarea', rows: 2, defaultValue: settings.operating_hours_ms },
            { name: 'operating_hours_en', label: L('Waktu operasi (English)', 'Operating hours (English)'), type: 'textarea', rows: 2, defaultValue: settings.operating_hours_en },
            { name: 'cancellation_terms_ms', label: L('Terma pembatalan (BM)', 'Cancellation terms (BM)'), type: 'textarea', rows: 5, defaultValue: settings.cancellation_terms_ms, hint: L('Dipaparkan sebelum bayaran dan dimasukkan ke dalam perjanjian. Nyatakan tarikh akhir dan jumlah bayaran balik dengan tepat.', 'Shown before payment and included in the agreement. State deadlines and refund amounts precisely.') },
            { name: 'cancellation_terms_en', label: L('Terma pembatalan (English)', 'Cancellation terms (English)'), type: 'textarea', rows: 5, defaultValue: settings.cancellation_terms_en },
            { name: 'lead_time_hours', label: L('Notis minimum sebelum ambil (jam)', 'Minimum notice before pickup (hours)'), type: 'number', required: true, min: 0, max: 720, inputMode: 'numeric', defaultValue: String(settings.lead_time_hours) },
            { name: 'verification_deadline_hours', label: L('Tarikh akhir pengesahan (jam sebelum ambil)', 'Verification deadline (hours before pickup)'), type: 'number', required: true, min: 0, max: 720, inputMode: 'numeric', defaultValue: String(settings.verification_deadline_hours) },
            { name: 'hold_minutes', label: L('Tempoh tahanan semasa bayaran (minit, 30–120)', 'Checkout hold (minutes, 30–120)'), type: 'number', required: true, min: 30, max: 120, inputMode: 'numeric', defaultValue: String(settings.hold_minutes) },
            {
              name: 'host_response_hours',
              label: L('Masa hos menjawab permintaan (jam, 1–72)', 'Time for a host to answer a request (hours, 1–72)'),
              type: 'number',
              required: true,
              min: 1,
              max: 72,
              inputMode: 'numeric',
              defaultValue: String(settings.host_response_hours),
              hint: L('Untuk kereta minta dahulu. Tanpa jawapan dalam masa ini, permintaan tamat dan tarikhnya dilepaskan.', 'For request-first cars. With no answer in this time, the request ends and its dates are released.'),
            },
            {
              name: 'payment_window_hours',
              label: L('Masa penyewa membayar selepas diterima (jam, 1–72)', 'Time for the renter to pay after an accept (hours, 1–72)'),
              type: 'number',
              required: true,
              min: 1,
              max: 72,
              inputMode: 'numeric',
              defaultValue: String(settings.payment_window_hours),
              hint: L('Kedua-dua masa tamat tidak lewat daripada notis minimum sebelum ambil.', 'Both end no later than the minimum notice before pickup.'),
            },
            { name: 'max_rental_days', label: L('Tempoh sewa maksimum (hari)', 'Maximum rental length (days)'), type: 'number', required: true, min: 1, max: 365, inputMode: 'numeric', defaultValue: String(settings.max_rental_days) },
            { name: 'document_retention_days', label: L('Simpan dokumen pengenalan (hari selepas sewaan; 0 = jangan padam automatik)', 'Keep identity documents (days after the rental; 0 = never auto-delete)'), type: 'number', required: true, min: 0, max: 3650, inputMode: 'numeric', defaultValue: String(settings.document_retention_days) },
            {
              name: 'payment_provider',
              label: L('Penyedia bayaran utama', 'Primary payment provider'),
              type: 'select',
              required: true,
              defaultValue: settings.payment_provider ?? 'billplz',
              options: [
                { value: 'billplz', label: L('Billplz (FPX dan kad)', 'Billplz (FPX and card)') },
                { value: 'stripe', label: 'Stripe' },
              ],
              hint: L('Pelanggan dihantar ke penyedia ini. Yang satu lagi digunakan secara automatik hanya jika penyedia utama gagal mencipta bayaran. Bayaran balik Billplz dibuat secara manual.', 'Customers are sent to this provider. The other is used automatically only if the primary cannot create the payment. Billplz refunds are made manually.'),
            },
            { name: 'email_from', label: L('Emel penghantar', 'Sender email'), defaultValue: settings.email_from, placeholder: 'Bangi Car Rental <tempahan@bangicarrental.my>', hint: L('Domain mesti disahkan di Resend.', 'The domain must be verified in Resend.') },
            { name: 'email_reply_to', label: L('Emel balasan', 'Reply-to email'), type: 'email', inputMode: 'email', defaultValue: settings.email_reply_to },
            { name: 'admin_alert_email', label: L('Emel amaran admin', 'Admin alert email'), type: 'email', inputMode: 'email', defaultValue: settings.admin_alert_email, hint: L('Menerima amaran tempahan dibayar, dokumen untuk disemak dan isu bayaran.', 'Receives alerts for paid bookings, documents to review and payment issues.') },
          ]}
        />
      </Section>

      <Section id="hosting" title={L('Hos komuniti', 'Community hosting')}>
        {!settings.fees_confirmed && (
          <p className="notice mb-3 text-sm" data-testid="fees-unconfirmed">
            {L('Yuran perkhidmatan dan komisen hos belum disahkan. Semak nilainya, kemudian simpan tetapan hos sekali (walaupun tiada yang diubah).', 'The service fee and host commission are not confirmed yet. Check the values, then save the host settings once (even if nothing changes).')}
          </p>
        )}
        <AdminForm
          action={saveHostSettingsAction}
          hidden={{ form_id: 'hosting-' }}
          submitLabel={L('Simpan tetapan hos', 'Save host settings')}
          fields={[
            { name: 'community_bookings_enabled', label: L('Benarkan tempahan untuk kereta komuniti', 'Allow bookings on community cars'), type: 'checkbox', defaultValue: settings.community_bookings_enabled ? 'on' : '', hint: L('Jika dimatikan, kereta hos dipaparkan tetapi tidak boleh ditempah.', 'When off, hosts’ cars are shown but cannot be booked.') },
            { name: 'host_postcodes', label: L('Poskod yang boleh menjadi hos', 'Postcodes that can host'), required: true, defaultValue: settings.host_postcodes.join(', '), hint: L('5 digit, dipisahkan dengan koma. Pemohon di luar poskod ini ditolak.', '5 digits, separated by commas. Applicants outside these postcodes are refused.') },
            { name: 'max_vehicle_age_years', label: L('Umur kereta maksimum (tahun)', 'Maximum car age (years)'), type: 'number', required: true, min: 1, max: 50, inputMode: 'numeric', defaultValue: String(settings.max_vehicle_age_years) },
            { name: 'renter_fee_pct', label: L('Yuran perkhidmatan penyewa (% daripada sewa, 0–30)', 'Renter service fee (% of the rental, 0–30)'), type: 'number', required: true, min: 0, max: 30, step: 0.01, inputMode: 'decimal', defaultValue: String(settings.renter_fee_pct), hint: L('Ditambah pada jumlah sewa yang dibayar penyewa. Perubahan hanya terpakai pada tempahan yang dibuat selepas ini; setiap tempahan menyimpan peratusannya sendiri.', 'Added to the rental the renter pays. A change applies only to bookings made afterwards; each booking keeps its own percentage.') },
            { name: 'host_commission_pct', label: L('Komisen hos (% daripada sewa, 0–50)', 'Host commission (% of the rental, 0–50)'), type: 'number', required: true, min: 0, max: 50, step: 0.01, inputMode: 'decimal', defaultValue: String(settings.host_commission_pct), hint: L('Diambil daripada sewa hos komuniti; kereta syarikat tiada komisen. Perubahan hanya terpakai pada tempahan yang dibuat selepas ini; setiap tempahan menyimpan peratusannya sendiri.', "Taken from a community host's rental; the business's own cars have none. A change applies only to bookings made afterwards; each booking keeps its own percentage.") },
            { name: 'deposit_release_hours', label: L('Deposit dipulangkan selepas (jam, 0–720)', 'Deposit returned after (hours, 0–720)'), type: 'number', required: true, min: 0, max: 720, inputMode: 'numeric', defaultValue: String(settings.deposit_release_hours), hint: L('Jam selepas kereta dipulangkan sebelum deposit dalam talian dipulangkan secara automatik, jika tiada masalah dicatat. Terpakai pada pemulangan yang disahkan selepas ini.', 'Hours after the car is returned before an online deposit is returned automatically, when no problem was flagged. Applies to returns confirmed afterwards.') },
            ...presetFields,
            { name: 'host_cancel_penalty', label: L('Penalti hos membatalkan tempahan yang disahkan (RM)', 'Penalty for a host cancelling a confirmed booking (RM)'), required: true, inputMode: 'decimal', defaultValue: (settings.host_cancel_penalty_sen / 100).toFixed(2), hint: L('Terpakai pada pembatalan selepas ini.', 'Applies to cancellations made afterwards.') },
            { name: 'host_cancel_flag_count', label: L('Tandakan hos selepas pembatalan sebanyak', 'Flag a host after this many cancellations'), type: 'number', required: true, min: 1, max: 100, inputMode: 'numeric', defaultValue: String(settings.host_cancel_flag_count) },
            { name: 'host_cancel_flag_days', label: L('...dalam tempoh (hari)', '...within (days)'), type: 'number', required: true, min: 1, max: 365, inputMode: 'numeric', defaultValue: String(settings.host_cancel_flag_days) },
            { name: 'no_show_wait_minutes', label: L('Tunggu penyewa yang tidak hadir (minit)', 'Wait for a renter who has not come (minutes)'), type: 'number', required: true, min: 0, max: 1440, inputMode: 'numeric', defaultValue: String(settings.no_show_wait_minutes), hint: L('Selepas masa ambil, hos boleh menanda penyewa tidak hadir hanya selepas tempoh ini.', 'After the pickup time, the host can mark the renter a no-show only once this long has passed.') },
            { name: 'host_terms_version', label: L('Versi terma hos', 'Host terms version'), type: 'number', required: true, min: 1, max: 1000, inputMode: 'numeric', defaultValue: String(settings.host_terms_version), hint: L('Naikkan versi apabila terma berubah, supaya persetujuan direkodkan bagi versi yang betul.', 'Raise the version when the terms change, so each acceptance is recorded against the right text.') },
            { name: 'host_terms_ms', label: L('Terma hos (BM)', 'Host terms (BM)'), type: 'textarea', rows: 8, defaultValue: settings.host_terms_ms },
            { name: 'host_terms_en', label: L('Terma hos (English)', 'Host terms (English)'), type: 'textarea', rows: 8, defaultValue: settings.host_terms_en },
          ]}
        />
      </Section>

      <Section id="places" title={L('Tempat serahan', 'Handover places')}>
        <p className="mb-3 text-sm leading-relaxed" data-testid="maps-status">
          <span className="font-semibold">{L('Penghantaran ke alamat: ', 'Address delivery: ')}</span>
          {maps === 'live' ? (
            <span className="tag tag-live">{L('Tersedia (Google Maps)', 'Available (Google Maps)')}</span>
          ) : maps === 'fake' ? (
            <span className="tag tag-warn">{L('Ujian tempatan: tempat dan jarak palsu', 'Local test: made-up places and distances')}</span>
          ) : (
            <>
              <span className="tag tag-danger">{L('Belum dikonfigurasi', 'Not configured')}</span>{' '}
              {L('Tambah ', 'Add ')}<code>GOOGLE_MAPS_API_KEY</code>{L(' di Coolify.', ' in Coolify.')}
            </>
          )}
        </p>
        {placeGaps.length > 0 && (
          <div className="notice notice-warn mb-3 text-sm leading-relaxed" data-testid="places-agreement-warning">
            <strong className="block">
              {L(
                'KLIA dan penghantaran ke alamat tidak ditawarkan kepada penyewa sehingga perjanjian yang diterbitkan menamakan tempat dan bayaran penghantaran.',
                'KLIA and address delivery are not offered to renters until the published agreement names the places and the delivery fees.',
              )}
            </strong>
            <ul className="mt-1 list-disc pl-5">
              {placeGaps.map((gap) => (
                <li key={gap.locale}>
                  {gap.locale === 'ms' ? 'BM' : 'English'}: {L('tiada ', 'missing ')}
                  {gap.missing.map((name) => `{{${name}}}`).join(', ')}
                </li>
              ))}
            </ul>
            <Link href="/admin/agreement" className="underline">
              {L('Semak dan terbitkan draf perjanjian', 'Review and publish the agreement draft')}
            </Link>
          </div>
        )}
        <p className="field-hint mb-3">
          {L(
            'Had ini terpakai pada setiap kereta. Sebut harga mengambil nilai yang lebih rendah antara nilai kereta dan had, jadi had yang diturunkan terpakai serta-merta. Hos tidak boleh menghidupkan KLIA selagi mana-mana arahan di bawah kosong.',
            "These caps apply to every car. A quote takes the lower of the car's value and the cap, so a lowered cap applies at once. A host cannot turn KLIA on while any of the instructions below is empty.",
          )}
        </p>
        <AdminForm
          action={savePlacesSettingsAction}
          hidden={{ form_id: 'places-' }}
          submitLabel={L('Simpan tempat serahan', 'Save handover places')}
          fields={[
            { name: 'klia_fee_cap', label: L('Had bayaran KLIA sehala (RM)', 'KLIA fee cap, each way (RM)'), required: true, inputMode: 'decimal', defaultValue: rm(settings.klia_fee_cap_sen), hint: L('0 hingga 1000.', '0 to 1000.') },
            { name: 'delivery_base_fee_cap', label: L('Had bayaran asas penghantaran sehala (RM)', 'Delivery base fee cap, each way (RM)'), required: true, inputMode: 'decimal', defaultValue: rm(settings.delivery_base_fee_cap_sen), hint: L('0 hingga 1000.', '0 to 1000.') },
            { name: 'delivery_per_km_cap', label: L('Had bayaran penghantaran sekilometer (RM)', 'Delivery fee per km cap (RM)'), required: true, inputMode: 'decimal', defaultValue: rm(settings.delivery_per_km_cap_sen), hint: L('0 hingga 100.', '0 to 100.') },
            { name: 'delivery_max_km_cap', label: L('Had jarak penghantaran (km)', 'Delivery distance cap (km)'), type: 'number', required: true, min: 1, max: 300, inputMode: 'numeric', defaultValue: String(settings.delivery_max_km_cap), hint: L('1 hingga 300.', '1 to 300.') },
            { name: 'klia_t1_instructions_ms', label: L('Tempat bertemu di KLIA T1 (BM)', 'Meeting point at KLIA T1 (BM)'), type: 'textarea', rows: 3, defaultValue: settings.klia_t1_instructions_ms, hint: L('Dipaparkan kepada penyewa yang memilih KLIA T1.', 'Shown to renters who pick KLIA T1.') },
            { name: 'klia_t1_instructions_en', label: L('Tempat bertemu di KLIA T1 (English)', 'Meeting point at KLIA T1 (English)'), type: 'textarea', rows: 3, defaultValue: settings.klia_t1_instructions_en },
            { name: 'klia_t2_instructions_ms', label: L('Tempat bertemu di KLIA T2 (BM)', 'Meeting point at KLIA T2 (BM)'), type: 'textarea', rows: 3, defaultValue: settings.klia_t2_instructions_ms, hint: L('Dipaparkan kepada penyewa yang memilih KLIA T2.', 'Shown to renters who pick KLIA T2.') },
            { name: 'klia_t2_instructions_en', label: L('Tempat bertemu di KLIA T2 (English)', 'Meeting point at KLIA T2 (English)'), type: 'textarea', rows: 3, defaultValue: settings.klia_t2_instructions_en },
          ]}
        />
      </Section>

      <Section id="integrations" title={L('Status integrasi', 'Integration status')}>
        <p className="field-hint mb-2">{L('Nilai rahsia ditetapkan sebagai pemboleh ubah persekitaran di Coolify dan tidak dipaparkan di sini.', 'Secret values are set as environment variables in Coolify and are never shown here.')}</p>
        <dl>
          <Row label={L('Penyedia bayaran yang digunakan', 'Payment provider in use')}>
            <span className="font-bold">{launch.provider === 'billplz' ? 'Billplz' : 'Stripe'}</span>{' '}
            <span className={mode === 'live' ? 'tag tag-live' : mode === 'test' ? 'tag tag-warn' : 'tag tag-danger'}>{mode === 'live' ? 'LIVE' : mode === 'test' ? 'TEST' : L('Tiada kunci', 'No key')}</span>
          </Row>
          <Row label={L('Sandaran jika gagal', 'Backup if it fails')}>
            {launch.backup ? (launch.backup === 'billplz' ? 'Billplz' : 'Stripe') : <span className="text-muted">{L('Tiada (perlu kunci dalam mod yang sama)', 'None (needs keys in the same mode)')}</span>}
          </Row>
          <Row label="Billplz">
            {has('BILLPLZ_API_KEY') && has('BILLPLZ_COLLECTION_ID') && has('BILLPLZ_X_SIGNATURE_KEY') ? (
              <span className={process.env.BILLPLZ_SANDBOX === 'false' ? 'tag tag-live' : 'tag tag-warn'}>{process.env.BILLPLZ_SANDBOX === 'false' ? 'LIVE' : 'SANDBOX'}</span>
            ) : no}
          </Row>
          <Row label="STRIPE_SECRET_KEY">{has('STRIPE_SECRET_KEY') ? yes : no}</Row>
          <Row label="STRIPE_WEBHOOK_SECRET">{has('STRIPE_WEBHOOK_SECRET') ? yes : no}</Row>
          <Row label="RESEND_API_KEY">{has('RESEND_API_KEY') ? yes : no}</Row>
          <Row label="CRON_SECRET">{has('CRON_SECRET') ? yes : no}</Row>
          <Row label="APP_URL">{process.env.APP_URL || no}</Row>
          <Row label={L('Emel menunggu dihantar', 'Emails waiting to send')}>{pending.count ?? 0}</Row>
          <Row label={L('Emel gagal', 'Emails failed')}>{(failed.count ?? 0) > 0 ? <span className="tag tag-danger">{failed.count}</span> : 0}</Row>
        </dl>
      </Section>
    </div>
  );
}
