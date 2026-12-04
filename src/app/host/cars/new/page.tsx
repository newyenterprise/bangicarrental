import type { Metadata } from 'next';
import Link from 'next/link';
import { requireHost } from '@/lib/host/auth';
import { carFormValues, carModelOptions, placeCaps } from '@/lib/host/car-form';
import { getCarModels } from '@/lib/host/listings';
import { getLocale, pick } from '@/lib/i18n/server';
import { getSettings } from '@/lib/settings';
import { CarForm } from '../[id]/CarForm';
import { saveCarAction } from '../actions';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Tambah kereta', 'Add a car') };
}

export default async function NewCarPage() {
  await requireHost('/host/cars/new');
  const L = pick(await getLocale());
  const [models, settings] = await Promise.all([getCarModels(), getSettings()]);
  const options = carModelOptions(models, L, { admin: false });

  return (
    <>
      <p>
        <Link href="/host" className="btn-plain text-sm underline">← {L('Kereta saya', 'My cars')}</Link>
      </p>
      <h1 className="h-display text-3xl">{L('Tambah kereta', 'Add a car')}</h1>
      <p className="text-sm leading-relaxed text-muted">
        {L(
          'Isi butiran kereta. Selepas disimpan, anda boleh memuat naik gambar dan dokumen, kemudian menghantarnya untuk semakan.',
          'Fill in the car details. After saving you can upload photos and papers, then send it for review.',
        )}
      </p>
      <section className="card">
        {options.length === 0 ? (
          <p className="text-sm text-muted">{L('Belum ada jenis kereta tersedia. Cuba lagi nanti.', 'No car types are available yet. Please try again later.')}</p>
        ) : (
          <CarForm action={saveCarAction} models={options} initial={carFormValues(null, options[0].id)} caps={placeCaps(settings)} submitLabel={L('Simpan dan teruskan', 'Save and continue')} />
        )}
      </section>
    </>
  );
}
