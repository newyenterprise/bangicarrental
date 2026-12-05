import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { SiteHeader } from '@/components/SiteChrome';
import { DriverStatusTag } from '@/components/renter/StatusTags';
import { requireUser } from '@/lib/auth';
import { documentSlot, driverCountriesComplete, driverDetailsComplete, missingDocuments } from '@/lib/booking-state';
import { countryOptions, permitRequired } from '@/lib/countries';
import { driverEditable, driverOnActiveRental } from '@/lib/drivers';
import { getI18n } from '@/lib/i18n/server';
import { UUID, getOwnedBooking } from '@/lib/renter/data';
import { createUserClient } from '@/lib/supabase/server';
import { klDateKey } from '@/lib/time';
import type { DocumentRow, DocumentSlot, Driver } from '@/lib/types';
import { DocumentUpload } from './DocumentUpload';
import { DriverForm } from './DriverForm';
import { SubmitDriver } from './SubmitDriver';

export async function generateMetadata(): Promise<Metadata> {
  const { d } = await getI18n();
  return { title: d.driver.metaTitle, robots: { index: false } };
}

export default async function DriverPage({ params, searchParams }: PageProps<'/account/drivers/[driverId]'>) {
  const { driverId } = await params;
  const query = await searchParams;
  if (!UUID.test(driverId)) notFound();
  const requested = typeof query.booking === 'string' && UUID.test(query.booking) ? query.booking : null;
  const user = await requireUser(`/account/drivers/${driverId}${requested ? `?booking=${requested}` : ''}`);
  const { d, locale } = await getI18n();

  // Read through the renter's session: RLS hides other accounts' drivers and documents.
  const supabase = await createUserClient();
  const [{ data: driverRow }, { data: docRows }, back] = await Promise.all([
    supabase.from('drivers').select('*').eq('id', driverId).eq('owner_id', user.id).maybeSingle(),
    supabase.from('documents').select('*').eq('driver_id', driverId).eq('status', 'active'),
    requested ? getOwnedBooking(requested) : Promise.resolve(null),
  ]);
  if (!driverRow) notFound();
  const driver = driverRow as Driver;
  const documents = (docRows ?? []) as DocumentRow[];
  const bookingId = back?.booking.id ?? null;

  const onActiveRental = await driverOnActiveRental(driver.id);
  const editable = driverEditable(driver, onActiveRental);
  const canSubmit = editable && (driver.status === 'draft' || driver.status === 'correction_requested');
  const ready = driverDetailsComplete(driver) && driverCountriesComplete(driver) && missingDocuments(driver, documents).length === 0;
  const docId = (slot: DocumentSlot) => documents.find((x) => documentSlot(x) === slot)?.id ?? null;
  // The permit slot shows while the saved licence country needs one, and also while a permit is on file.
  const permitNeeded = permitRequired(driver.licence_country);
  const showPermit = permitNeeded || !!docId('permit');

  return (
    <>
      <SiteHeader />
      <main className="container-narrow space-y-5 py-4">
        <Link href={bookingId ? `/bookings/${bookingId}` : '/account/drivers'} className="btn-plain -ml-2 text-sm">
          <span aria-hidden>←</span>&nbsp;{bookingId ? d.driver.backToBooking : d.driver.listTitle}
        </Link>
        <header className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h1 className="h-display text-3xl">{driver.full_name || d.driver.title}</h1>
            <p className="mt-1 text-sm text-muted">{driver.is_self ? d.driver.self : d.driver.other}</p>
          </div>
          <DriverStatusTag status={driver.status} d={d} />
        </header>

        {driver.status === 'correction_requested' && (
          <div className="notice notice-danger" role="alert" data-testid="correction-reason">
            <strong>{d.driver.correctionTitle}</strong>
            <p className="mt-1 whitespace-pre-line">{driver.correction_reason}</p>
          </div>
        )}
        {onActiveRental && <p className="notice notice-warn">{d.driver.lockedActive}</p>}
        {!onActiveRental && driver.status === 'submitted' && (
          <p className="notice notice-warn">{d.driver.lockedSubmitted} {d.driver.editSubmittedNote}</p>
        )}
        {!onActiveRental && driver.status === 'approved' && (
          <p className="notice" data-testid="approved-note">{d.driver.lockedApproved} {d.driver.editApprovedNote}</p>
        )}

        <section className="card" aria-labelledby="details-title">
          <h2 id="details-title" className="text-lg font-bold">{d.driver.title}</h2>
          {editable && <p className="mt-1 mb-4 text-sm text-muted">{d.driver.intro}</p>}
          <div className={editable ? '' : 'mt-4'}>
            <DriverForm
              driverId={driver.id}
              needsAddress={driver.is_self}
              editable={editable}
              minExpiry={klDateKey(new Date())}
              countries={countryOptions(locale)}
              initial={{
                full_name: driver.full_name,
                id_type: driver.id_type,
                id_number: driver.id_number,
                date_of_birth: driver.date_of_birth ?? '',
                phone: driver.phone,
                address: driver.address,
                licence_number: driver.licence_number,
                licence_expiry: driver.licence_expiry ?? '',
                nationality: driver.nationality ?? '',
                licence_country: driver.licence_country ?? '',
              }}
            />
          </div>
        </section>

        <section className="card" aria-labelledby="documents-title">
          <h2 id="documents-title" className="text-lg font-bold">{d.driver.documents}</h2>
          {editable && (
            <p className="mt-1 text-sm leading-relaxed text-muted">
              {d.driver.photoTips} {d.driver.fileRules}
            </p>
          )}
          <div className="mt-3 space-y-3">
            <DocumentUpload driverId={driver.id} kind="identity" label={d.driver.identityDoc} documentId={docId('identity')} editable={editable} />
            <DocumentUpload driverId={driver.id} kind="licence" label={d.driver.licenceDoc} documentId={docId('licence')} editable={editable} />
            {showPermit && (
              <div data-testid="permit-slot">
                {permitNeeded && (
                  <p className="mb-2 text-sm text-muted">{driver.permit_waived_at ? d.driver.permitWaived : d.driver.permitIntro}</p>
                )}
                <DocumentUpload driverId={driver.id} kind="permit" label={d.driver.permitDoc} documentId={docId('permit')} editable={editable} />
              </div>
            )}
          </div>
        </section>

        {canSubmit && <SubmitDriver driverId={driver.id} ready={ready} bookingId={bookingId} />}
      </main>
    </>
  );
}
