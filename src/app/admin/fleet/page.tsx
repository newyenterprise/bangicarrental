import Image from 'next/image';
import Link from 'next/link';
import { AdminForm } from '@/components/admin/AdminForm';
import { FileUpload } from '@/components/admin/FileUpload';
import { Disclosure, Empty, PageTitle, Section } from '@/components/admin/ui';
import type { Field } from '@/lib/admin/form';
import { requireAdmin } from '@/lib/auth';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';
import type { Vehicle, VehicleModel } from '@/lib/types';
import { confirmationsAction, saveModelAction } from './actions';

export default async function AdminFleetPage() {
  await requireAdmin('/admin/fleet');
  const L = pick(await getLocale());
  const db = createServiceClient();
  const [{ data: modelRows }, { data: vehicleRows }, settings] = await Promise.all([
    db.from('vehicle_models').select('*').order('sort_order').order('name'),
    db.from('vehicles').select('*').order('created_at'),
    getSettings(),
  ]);
  const models = (modelRows ?? []) as VehicleModel[];
  const vehicles = (vehicleRows ?? []) as Vehicle[];
  const limit = (sen: number | null | undefined) => (sen == null ? '' : (sen / 100).toFixed(2));

  const priceLimits = (m: VehicleModel) => {
    const unit = `/ 24 ${L('jam', 'hours')}`;
    if (m.min_daily_rate_sen === null && m.max_daily_rate_sen === null) return L('Harga harian: tiada had', 'Daily price: no limit');
    if (m.min_daily_rate_sen !== null && m.max_daily_rate_sen !== null) return `${formatRM(m.min_daily_rate_sen)} – ${formatRM(m.max_daily_rate_sen)} ${unit}`;
    return m.min_daily_rate_sen !== null ? `${L('Dari', 'From')} ${formatRM(m.min_daily_rate_sen)} ${unit}` : `${L('Sehingga', 'Up to')} ${formatRM(m.max_daily_rate_sen ?? 0)} ${unit}`;
  };

  const statusOptions = [
    { value: 'hidden', label: L('Tersembunyi (tidak dipaparkan)', 'Hidden (not shown)') },
    { value: 'preview', label: L('Pratonton ("Dalam perancangan", tidak boleh ditempah)', 'Preview ("Planned addition", cannot be booked)') },
    { value: 'bookable', label: L('Boleh ditempah', 'Bookable') },
  ];
  const statusLabel: Record<string, string> = { hidden: L('Tersembunyi', 'Hidden'), preview: L('Pratonton', 'Preview'), bookable: L('Boleh ditempah', 'Bookable') };

  const modelFields = (m?: VehicleModel): Field[] => [
    { name: 'name', label: L('Nama model', 'Model name'), required: true, defaultValue: m?.name },
    { name: 'slug', label: L('Slug URL', 'URL slug'), required: true, defaultValue: m?.slug, hint: L('Huruf kecil dan sengkang, cth. toyota-vellfire', 'Lowercase and hyphens, e.g. toyota-vellfire') },
    { name: 'seats', label: L('Tempat duduk', 'Seats'), type: 'number', required: true, min: 1, max: 20, inputMode: 'numeric', defaultValue: String(m?.seats ?? 7) },
    { name: 'transmission', label: L('Transmisi', 'Transmission'), type: 'select', required: true, defaultValue: m?.transmission ?? 'automatic', options: [{ value: 'automatic', label: L('Automatik', 'Automatic') }, { value: 'manual', label: 'Manual' }] },
    { name: 'tagline_ms', label: L('Keterangan ringkas (BM)', 'Short description (BM)'), defaultValue: m?.tagline_ms },
    { name: 'tagline_en', label: L('Keterangan ringkas (English)', 'Short description (English)'), defaultValue: m?.tagline_en },
    { name: 'min_daily_rate', label: L('Harga harian minimum hos (RM)', 'Lowest daily price a host may set (RM)'), inputMode: 'decimal', defaultValue: limit(m?.min_daily_rate_sen), hint: L('Kosongkan jika tiada had.', 'Leave blank for no limit.') },
    { name: 'max_daily_rate', label: L('Harga harian maksimum hos (RM)', 'Highest daily price a host may set (RM)'), inputMode: 'decimal', defaultValue: limit(m?.max_daily_rate_sen), hint: L('Kosongkan jika tiada had.', 'Leave blank for no limit.') },
    { name: 'max_deposit', label: L('Deposit maksimum hos (RM)', 'Highest deposit a host may ask (RM)'), inputMode: 'decimal', defaultValue: limit(m?.max_deposit_sen), hint: L('Kosongkan jika tiada had. Had ditolak jika kereta yang disenaraikan atau menunggu semakan melanggarnya.', 'Leave blank for no limit. A limit is refused if a listed or pending car would break it.') },
    { name: 'sort_order', label: L('Susunan paparan', 'Display order'), type: 'number', min: 0, max: 999, inputMode: 'numeric', defaultValue: String(m?.sort_order ?? models.length + 1) },
    { name: 'status', label: L('Keterlihatan', 'Visibility'), type: 'select', required: true, defaultValue: m?.status ?? 'preview', options: statusOptions },
  ];

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={L('Armada', 'Fleet')}>
        <Link href="/admin/listings" className="btn btn-secondary btn-sm">{L('Senarai kereta', 'Listings')} →</Link>
      </PageTitle>
      <p className="field-hint">{L('Halaman ini mengurus jenis kereta dan had harga hos. Kereta, harga dan gambar diurus di Senarai kereta.', 'This page manages car types and the price limits for hosts. Cars, prices and photos are managed under Listings.')}</p>

      <Section id="confirm" title={L('Pengesahan pelancaran', 'Launch confirmation')}>
        <p className="field-hint mb-3">{L('Tandakan apabila kadar dan deposit di bawah adalah nilai sebenar perniagaan anda, bukan nilai contoh.', 'Tick these once the rates and deposits below are your real business values, not sample values.')}</p>
        <AdminForm
          action={confirmationsAction}
          hidden={{ form_id: 'confirm-' }}
          compact
          submitLabel={L('Simpan pengesahan', 'Save confirmation')}
          fields={[
            { name: 'rates_confirmed', label: L('Kadar sewa adalah kadar sebenar', 'Rental rates are the real rates'), type: 'checkbox', defaultValue: settings.rates_confirmed ? 'on' : '' },
            { name: 'deposit_confirmed', label: L('Jumlah deposit adalah jumlah sebenar', 'Deposit amounts are the real amounts'), type: 'checkbox', defaultValue: settings.deposit_confirmed ? 'on' : '' },
          ]}
        />
      </Section>

      {models.length === 0 && <Empty>{L('Tiada model lagi.', 'No models yet.')}</Empty>}
      {models.map((model) => {
        const listed = vehicles.filter((v) => v.model_id === model.id && v.listing_status === 'listed').length;
        return (
          <Section
            key={model.id}
            id={`model-${model.slug}`}
            title={model.name}
            aside={<span className={`tag ${model.status === 'bookable' ? 'tag-live' : model.status === 'hidden' ? 'tag-danger' : ''}`}>{statusLabel[model.status]}</span>}
          >
            <div className="flex flex-wrap items-center gap-4">
              {model.image_url ? (
                <Image src={model.image_url} alt="" width={160} height={90} unoptimized className="h-auto w-32 object-contain" />
              ) : (
                <span className="tag tag-warn">{L('Tiada gambar', 'No image')}</span>
              )}
              <div className="text-sm">
                <p className="font-bold">{priceLimits(model)}</p>
                <p className="text-muted">{L('Deposit', 'Deposit')} {model.max_deposit_sen === null ? L('tiada had', 'no limit') : `${L('maks', 'up to')} ${formatRM(model.max_deposit_sen)}`} · {listed} {L('kereta disenaraikan', 'listed car(s)')}</p>
                <div className="mt-2">
                  <FileUpload url="/api/admin/model-image" fields={{ model_id: model.id }} label={L('Tukar gambar', 'Change image')} accept="image/jpeg,image/png,image/webp" />
                </div>
              </div>
            </div>

            <Disclosure summary={L('Sunting model', 'Edit model')}>
              <AdminForm action={saveModelAction} hidden={{ model_id: model.id, form_id: `model-${model.id}-` }} submitLabel={L('Simpan model', 'Save model')} fields={modelFields(model)} />
            </Disclosure>
          </Section>
        );
      })}

      <Section id="new-model" title={L('Tambah model', 'Add a model')}>
        <p className="field-hint mb-3">{L('Model baharu bermula sebagai Pratonton atau Tersembunyi. Tambah kereta di Senarai kereta untuk membolehkan tempahan.', 'A new model starts as Preview or Hidden. Add a car under Listings to enable bookings.')}</p>
        <Disclosure summary={`+ ${L('Model baharu', 'New model')}`}>
          <AdminForm action={saveModelAction} hidden={{ form_id: 'model-new-' }} submitLabel={L('Tambah model', 'Add model')} fields={modelFields()} />
        </Disclosure>
      </Section>
    </div>
  );
}
