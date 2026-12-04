import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AdminForm } from '@/components/admin/AdminForm';
import { StatusTag } from '@/components/admin/ui';
import { CarPhotos } from '@/components/host/CarPhotos';
import { HostDocumentUpload } from '@/components/host/HostDocumentUpload';
import { ListingChecklist } from '@/components/host/ListingChecklist';
import { HOST_DOCUMENT_KIND, LISTING_STATUS } from '@/lib/admin/labels';
import { requireHost } from '@/lib/host/auth';
import { carFormValues, carModelOptions, placeCaps } from '@/lib/host/car-form';
import { CAR_DOCUMENT_KINDS, getCarDocuments, getCarModels, getCarPhotos } from '@/lib/host/listings';
import { canSubmitListing, hasBlockers, hostCanEditListing, listingBlockers } from '@/lib/host/rules';
import { getLocale, pick } from '@/lib/i18n/server';
import { UUID } from '@/lib/renter/data';
import { getSettings } from '@/lib/settings';
import { createUserClient } from '@/lib/supabase/server';
import type { Vehicle } from '@/lib/types';
import { setCarPausedAction, saveCarAction, submitCarAction } from '../actions';
import { CarForm } from './CarForm';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Kereta', 'Car') };
}

export default async function HostCarPage({ params }: PageProps<'/host/cars/[id]'>) {
  const { id } = await params;
  await requireHost(`/host/cars/${id}`);
  if (!UUID.test(id)) notFound();
  const L = pick(await getLocale());

  // Row level security shows the host their own cars only; anyone else's id is simply not found.
  const { data } = await (await createUserClient()).from('vehicles').select('*').eq('id', id).maybeSingle();
  if (!data) notFound();
  const vehicle = data as Vehicle;
  const [models, photos, documents, settings] = await Promise.all([getCarModels(), getCarPhotos(id), getCarDocuments(id), getSettings()]);
  const model = models.find((m) => m.id === vehicle.model_id);
  if (!model) notFound();

  const status = vehicle.listing_status;
  const editable = hostCanEditListing(status);
  const blockers = listingBlockers(vehicle, model, photos.length, new Set(documents.keys()), settings.max_vehicle_age_years, new Date(), true);
  const blocked = hasBlockers(blockers);
  const options = carModelOptions(models, L, { admin: false, currentModelId: vehicle.model_id });
  const hidden = (form: string, extra: Record<string, string> = {}) => ({ vehicle_id: vehicle.id, form_id: `${form}-`, ...extra });

  return (
    <>
      <p>
        <Link href="/host" className="btn-plain text-sm underline">← {L('Kereta saya', 'My cars')}</Link>
      </p>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h1 className="h-display text-3xl">{model.name}{vehicle.registration_no ? ` · ${vehicle.registration_no}` : ''}</h1>
        <span data-testid="car-status"><StatusTag status={status} labels={LISTING_STATUS} L={L} /></span>
      </div>

      {status === 'suspended' && (
        <div className="notice notice-danger" role="alert" data-testid="car-note">
          <strong>{L('Kereta ini digantung', 'This car is suspended')}</strong>
          {vehicle.review_note && <p className="mt-1 whitespace-pre-line">{vehicle.review_note}</p>}
          <p className="mt-1 text-sm">{L('Anda tidak boleh mengubahnya. Hubungi kami jika anda fikir ini satu kesilapan.', 'You cannot change it. Contact us if you think this is a mistake.')}</p>
        </div>
      )}
      {status === 'rejected' && (
        <div className="notice notice-danger" role="alert" data-testid="car-note">
          <strong>{L('Kereta ini belum diluluskan', 'This car was not approved')}</strong>
          {vehicle.review_note && <p className="mt-1 whitespace-pre-line">{vehicle.review_note}</p>}
          <p className="mt-1 text-sm">{L('Betulkan butiran, kemudian hantar semula untuk semakan.', 'Correct the details, then send it again for review.')}</p>
        </div>
      )}
      {status === 'pending_review' && (
        <div className="notice notice-warn" role="status" data-testid="car-review-note">
          <strong>{L('Sedang disemak', 'Being reviewed')}</strong>
          <p className="mt-1 text-sm">{L('Kami akan emel keputusan. Anda masih boleh mengemas kini butiran.', 'We will email the decision. You can still update the details.')}</p>
        </div>
      )}

      {editable && (status === 'draft' || status === 'rejected' || status === 'paused') && (
        <section className="card" aria-labelledby="checklist-title">
          <h2 id="checklist-title" className="mb-2 text-lg font-bold">{L('Senarai semak', 'Checklist')}</h2>
          <ListingChecklist blockers={blockers} model={model} maxAgeYears={settings.max_vehicle_age_years} L={L} />
          {canSubmitListing(status) && (
            <div className="mt-3">
              <AdminForm
                action={submitCarAction}
                hidden={hidden('submit')}
                fields={[]}
                submitLabel={L('Hantar untuk semakan', 'Send for review')}
                confirm={L('Hantar kereta ini untuk semakan?', 'Send this car for review?')}
                disabled={blocked}
              />
            </div>
          )}
        </section>
      )}

      {(status === 'listed' || status === 'paused') && (
        <section className="card" aria-labelledby="visibility-title">
          <h2 id="visibility-title" className="mb-1 text-lg font-bold">{status === 'listed' ? L('Kereta dipaparkan', 'Car is shown') : L('Kereta dijeda', 'Car is paused')}</h2>
          <p className="mb-3 text-sm text-muted">
            {status === 'listed'
              ? L('Jeda untuk berhenti menerima tempahan baharu. Anda boleh menyambungnya bila-bila masa.', 'Pause to stop taking new bookings. You can resume at any time.')
              : L('Kereta tidak dipaparkan dan tidak menerima tempahan baharu.', 'The car is not shown and takes no new bookings.')}
          </p>
          <AdminForm
            action={setCarPausedAction}
            hidden={hidden('pause', { to: status === 'listed' ? 'paused' : 'listed' })}
            fields={[]}
            secondary
            submitLabel={status === 'listed' ? L('Jeda kereta', 'Pause car') : L('Sambung kereta', 'Resume car')}
          />
        </section>
      )}

      <section className="card" aria-labelledby="photos-title">
        <h2 id="photos-title" className="mb-2 text-lg font-bold">{L('Gambar', 'Photos')} ({photos.length})</h2>
        <CarPhotos vehicleId={vehicle.id} photos={photos} editable={editable} L={L} />
      </section>

      <section className="card" aria-labelledby="papers-title">
        <h2 id="papers-title" className="text-lg font-bold">{L('Dokumen kereta', 'Car papers')}</h2>
        <p className="mt-1 text-sm leading-relaxed text-muted">
          {L(
            'Geran, cukai jalan dan insurans. Hanya anda dan admin boleh melihatnya. Menukar dokumen kereta yang disenaraikan atau dijeda menghantarnya semula untuk semakan.',
            'The grant, road tax and insurance. Only you and the admin can see them. Replacing a paper of a listed or paused car sends it back for review.',
          )}
        </p>
        <div className="mt-3 space-y-3">
          {CAR_DOCUMENT_KINDS.map((kind) => (
            <HostDocumentUpload key={kind} kind={kind} label={L(...HOST_DOCUMENT_KIND[kind])} documentId={documents.get(kind) ?? null} vehicleId={vehicle.id} editable={editable} />
          ))}
        </div>
      </section>

      {editable && (
        <section className="card" aria-labelledby="details-title">
          <h2 id="details-title" className="mb-3 text-lg font-bold">{L('Butiran kereta', 'Car details')}</h2>
          <p className="mb-3 text-sm text-muted">
            {L(
              'Menukar jenis kereta, no. pendaftaran, tahun atau tarikh tamat dokumen menghantar kereta yang disenaraikan atau dijeda semula untuk semakan. Harga dan keterangan tidak.',
              'Changing the car type, registration number, year or the papers\' expiry dates sends a listed or paused car back for review. Price and wording do not.',
            )}
          </p>
          <CarForm action={saveCarAction} hidden={{ vehicle_id: vehicle.id }} models={options} initial={carFormValues(vehicle, model.id)} caps={placeCaps(settings)} submitLabel={L('Simpan', 'Save')} />
        </section>
      )}
    </>
  );
}
