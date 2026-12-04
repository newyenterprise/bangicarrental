import Link from 'next/link';
import { PageTitle, Section } from '@/components/admin/ui';
import { CarForm } from '@/app/host/cars/[id]/CarForm';
import { requireAdmin } from '@/lib/auth';
import { carFormValues, carModelOptions, placeCaps } from '@/lib/host/car-form';
import { getCarModels } from '@/lib/host/listings';
import { getLocale, pick } from '@/lib/i18n/server';
import { getSettings } from '@/lib/settings';
import { createBusinessCarAction } from '../actions';

export default async function NewBusinessCarPage() {
  await requireAdmin('/admin/listings/new');
  const L = pick(await getLocale());
  const [models, settings] = await Promise.all([getCarModels(), getSettings()]);
  const options = carModelOptions(models, L, { admin: true });

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={L('Kereta untuk perniagaan', 'Car for the business')}>
        <Link href="/admin/listings" className="btn-plain text-sm underline">← {L('Senarai kereta', 'Listings')}</Link>
      </PageTitle>
      <Section id="new-car" title={L('Butiran kereta', 'Car details')}>
        <p className="mb-3 text-sm text-muted">
          {L(
            'Kereta ini milik perniagaan. Selepas disimpan, muat naik gambar dan dokumen, hantar untuk semakan, kemudian senaraikannya.',
            'This car belongs to the business. After saving, upload photos and papers, send it for review, then list it.',
          )}
        </p>
        {options.length === 0 ? (
          <p className="text-sm text-muted">{L('Tambah jenis kereta di Armada dahulu.', 'Add a car type under Fleet first.')}</p>
        ) : (
          <CarForm action={createBusinessCarAction} models={options} initial={carFormValues(null, options[0].id)} caps={placeCaps(settings)} submitLabel={L('Simpan dan teruskan', 'Save and continue')} strict={false} admin />
        )}
      </Section>
    </div>
  );
}
