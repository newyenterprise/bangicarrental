import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CarForm } from '@/app/host/cars/[id]/CarForm';
import { saveCarAction, submitCarAction } from '@/app/host/cars/actions';
import { AdminForm } from '@/components/admin/AdminForm';
import { Disclosure, PageTitle, Row, Section, StatusTag } from '@/components/admin/ui';
import { CarPhotos } from '@/components/host/CarPhotos';
import { HostDocumentUpload } from '@/components/host/HostDocumentUpload';
import { ListingChecklist } from '@/components/host/ListingChecklist';
import { HOST_DOCUMENT_KIND, LISTING_STATUS } from '@/lib/admin/labels';
import { requireAdmin } from '@/lib/auth';
import { carFormValues, carModelOptions, placeCaps } from '@/lib/host/car-form';
import { CAR_DOCUMENT_KINDS, OWN_LISTING_MESSAGE, getCarDocuments, getCarModels, getCarPhotos } from '@/lib/host/listings';
import { canDecideListing, canSubmitListing, hasBlockers, listingBlockers } from '@/lib/host/rules';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { UUID } from '@/lib/renter/data';
import { getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDate, formatDateTime } from '@/lib/time';
import type { Host, Vehicle } from '@/lib/types';
import { decideListingAction } from '../actions';

export default async function AdminListingPage({ params }: PageProps<'/admin/listings/[id]'>) {
  const { id } = await params;
  const actor = await requireAdmin(`/admin/listings/${id}`);
  if (!UUID.test(id)) notFound();
  const locale = await getLocale();
  const L = pick(locale);
  const db = createServiceClient();

  const { data } = await db.from('vehicles').select('*').eq('id', id).maybeSingle();
  if (!data) notFound();
  const vehicle = data as Vehicle;
  const [{ data: hostRow }, models, photos, documents, settings] = await Promise.all([
    db.from('hosts').select('*').eq('id', vehicle.host_id).maybeSingle(),
    getCarModels(),
    getCarPhotos(id),
    getCarDocuments(id),
    getSettings(),
  ]);
  const host = hostRow as Host | null;
  const model = models.find((m) => m.id === vehicle.model_id);
  if (!host || !model) notFound();

  const status = vehicle.listing_status;
  const own = host.user_id === actor.id;
  const hostName = host.is_business ? L('Perniagaan', 'The business') : host.display_name || host.legal_name || '-';
  const blockers = listingBlockers(vehicle, model, photos.length, new Set(documents.keys()), settings.max_vehicle_age_years, new Date(), !host.is_business);
  const blocked = hasBlockers(blockers);
  const hidden = (form: string, decision: string) => ({ vehicle_id: vehicle.id, decision, seen: vehicle.updated_at, form_id: `${form}-` });
  const name = `${model.name}${vehicle.registration_no ? ` · ${vehicle.registration_no}` : ''}`;
  const options = carModelOptions(models, L, { admin: true });
  const canList = canDecideListing(status, 'listed');
  const canReject = canDecideListing(status, 'rejected');
  const canSuspend = canDecideListing(status, 'suspended');

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={name}>
        <Link href="/admin/listings" className="btn-plain text-sm underline">← {L('Senarai kereta', 'Listings')}</Link>
      </PageTitle>

      <Section id="status" title={L('Status', 'Status')} aside={<span data-testid="listing-status"><StatusTag status={status} labels={LISTING_STATUS} L={L} /></span>}>
        <dl className="text-sm">
          <Row label={L('Hos', 'Host')}>
            {host.is_business ? hostName : <Link href={`/admin/hosts/${host.id}`} className="underline">{hostName}</Link>}
          </Row>
          <Row label={L('Harga sehari', 'Price per day')}>{vehicle.daily_rate_sen > 0 ? formatRM(vehicle.daily_rate_sen) : '-'}</Row>
          <Row label={L('Deposit', 'Deposit')}>{vehicle.deposit_sen > 0 ? formatRM(vehicle.deposit_sen) : '-'}</Row>
          <Row label={L('Kawasan', 'Area')}>{vehicle.area || '-'}</Row>
          <Row label={L('Alamat', 'Address')}>{vehicle.address || '-'}</Row>
          <Row label={L('Cukai jalan tamat', 'Road tax expires')}>{vehicle.road_tax_expiry ? formatDate(`${vehicle.road_tax_expiry}T00:00:00+08:00`, locale) : '-'}</Row>
          <Row label={L('Insurans tamat', 'Insurance expires')}>{vehicle.insurance_expiry ? formatDate(`${vehicle.insurance_expiry}T00:00:00+08:00`, locale) : '-'}</Row>
          <Row label={L('Dikemas kini', 'Updated')}>{formatDateTime(vehicle.updated_at, locale)}</Row>
        </dl>
        {vehicle.review_note && (
          <p className="mt-3 text-sm text-muted">
            {L('Nota keputusan', 'Decision note')}: <span className="block whitespace-pre-line text-ink">{vehicle.review_note}</span>
          </p>
        )}
      </Section>

      <Section id="checklist" title={L('Senarai semak', 'Checklist')}>
        <ListingChecklist blockers={blockers} model={model} maxAgeYears={settings.max_vehicle_age_years} L={L} />
      </Section>

      <Section id="documents" title={L('Dokumen kereta', 'Car papers')}>
        <div className="space-y-3">
          {CAR_DOCUMENT_KINDS.map((kind) => (
            <HostDocumentUpload key={kind} kind={kind} label={L(...HOST_DOCUMENT_KIND[kind])} documentId={documents.get(kind) ?? null} vehicleId={vehicle.id} />
          ))}
        </div>
        <p className="field-hint">{L('Pautan dokumen sah selama 60 saat dan setiap bukaan direkodkan dalam audit.', 'Document links last 60 seconds and every view is recorded in the audit log.')}</p>
      </Section>

      <Section id="photos" title={`${L('Gambar', 'Photos')} (${photos.length})`}>
        <CarPhotos vehicleId={vehicle.id} photos={photos} editable L={L} />
      </Section>

      <Section id="decision" title={L('Keputusan', 'Decision')}>
        {/* The outcome is read from the car, so it stays on the page after the form that made it is gone. */}
        {(status === 'listed' || status === 'rejected' || status === 'suspended') && (
          <p className="notice mb-3 text-sm" role="status" data-testid="listing-decision">
            {L('Keputusan semasa', 'Current decision')}: <StatusTag status={status} labels={LISTING_STATUS} L={L} />
          </p>
        )}
        {own && <p className="notice notice-warn text-sm" data-testid="own-listing">{L(...OWN_LISTING_MESSAGE)}</p>}
        {!own && status === 'draft' && !host.is_business && (
          <p className="text-sm text-muted">{L('Ini draf. Hos belum menghantarnya untuk semakan.', 'This is a draft. The host has not sent it for review yet.')}</p>
        )}
        {!own && canSubmitListing(status) && host.is_business && (
          <div className="mb-3">
            <AdminForm
              action={submitCarAction}
              hidden={{ vehicle_id: vehicle.id, form_id: 'submit-' }}
              compact
              fields={[]}
              submitLabel={L('Hantar untuk semakan', 'Send for review')}
              disabled={blocked}
            />
          </div>
        )}
        {!own && canList && (
          <AdminForm
            action={decideListingAction}
            hidden={hidden('list', 'listed')}
            compact
            fields={[]}
            submitLabel={status === 'suspended' ? L('Buka semula kereta', 'Reinstate car') : L('Senaraikan kereta', 'List car')}
            confirm={`${L('Senaraikan', 'List')} ${name}? ${L('Pastikan butiran sepadan dengan dokumen.', 'Make sure the details match the papers.')}`}
            disabled={blocked}
          />
        )}
        {!own && canReject && (
          <Disclosure summary={L('Tolak kereta', 'Reject car')}>
            <AdminForm
              action={decideListingAction}
              hidden={hidden('reject', 'rejected')}
              compact
              secondary
              submitLabel={L('Tolak', 'Reject')}
              fields={[{ name: 'note', label: L('Sebab (hos akan nampak)', 'Reason (the host will see this)'), type: 'textarea', required: true, rows: 3 }]}
            />
          </Disclosure>
        )}
        {!own && canSuspend && (
          <Disclosure summary={L('Gantung kereta', 'Suspend car')}>
            <AdminForm
              action={decideListingAction}
              hidden={hidden('suspend', 'suspended')}
              compact
              danger
              submitLabel={L('Gantung', 'Suspend')}
              confirm={L('Gantung kereta ini? Ia tidak lagi dipaparkan.', 'Suspend this car? It is no longer shown.')}
              fields={[{ name: 'note', label: L('Sebab (hos akan nampak)', 'Reason (the host will see this)'), type: 'textarea', required: true, rows: 3 }]}
            />
          </Disclosure>
        )}
      </Section>

      <Section id="details" title={L('Sunting butiran', 'Edit details')}>
        <p className="mb-3 text-sm text-muted">
          {L(
            'Perubahan admin tidak menghantar kereta semula untuk semakan. Harga di luar had jenis kereta disimpan dengan amaran.',
            'Admin changes do not send the car back for review. A price outside the car type’s limits is saved with a warning.',
          )}
        </p>
        <CarForm action={saveCarAction} hidden={{ vehicle_id: vehicle.id }} models={options} initial={carFormValues(vehicle, model.id)} caps={placeCaps(settings)} submitLabel={L('Simpan', 'Save')} strict={false} admin />
      </Section>
    </div>
  );
}
