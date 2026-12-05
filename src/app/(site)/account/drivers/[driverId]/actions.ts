'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { driverCountriesComplete, driverDetailsComplete, missingDocuments } from '@/lib/booking-state';
import { isCountryCode } from '@/lib/countries';
import { driverEditable, driverOnActiveRental, getOwnedDriver, statusAfterChange } from '@/lib/drivers';
import { enqueueEmail } from '@/lib/email/outbox';
import { getOwnedBooking } from '@/lib/renter/data';
import { createServiceClient } from '@/lib/supabase/server';
import { klDateKey } from '@/lib/time';
import type { DocumentRow } from '@/lib/types';

export type DriverValues = {
  full_name: string;
  id_type: string;
  id_number: string;
  date_of_birth: string;
  phone: string;
  address: string;
  licence_number: string;
  licence_expiry: string;
  /** ISO 3166-1 alpha-2 codes. */
  nationality: string;
  licence_country: string;
};
type Field = keyof DriverValues;

export type DriverState = {
  saved?: boolean;
  /** Field -> key in d.driver */
  errors?: Partial<Record<Field, 'errRequired' | 'errLicenceExpired' | 'errDob'>>;
  generic?: boolean;
  values?: DriverValues;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Booking pages show the account's drivers, so they are refreshed together. */
function refreshDriverPages() {
  revalidatePath('/account/drivers', 'layout');
  revalidatePath('/bookings', 'layout');
}

/**
 * Saves a driver's details. Changing a driver who was approved or is waiting for
 * review takes them back to draft: what was checked no longer matches, so every
 * booking they are on stops being ready until they are approved again.
 */
export async function saveDriver(_prev: DriverState, form: FormData): Promise<DriverState> {
  const text = (name: string, max: number) => String(form.get(name) ?? '').trim().slice(0, max);
  const values: DriverValues = {
    full_name: text('full_name', 120),
    id_type: form.get('id_type') === 'passport' ? 'passport' : 'mykad',
    id_number: text('id_number', 30),
    date_of_birth: text('date_of_birth', 10),
    phone: text('phone', 20),
    address: text('address', 400),
    licence_number: text('licence_number', 30),
    licence_expiry: text('licence_expiry', 10),
    nationality: text('nationality', 2).toUpperCase(),
    licence_country: text('licence_country', 2).toUpperCase(),
  };
  const owned = await getOwnedDriver(String(form.get('driver_id') ?? ''));
  if (!owned || !driverEditable(owned.driver, await driverOnActiveRental(owned.driver.id))) return { generic: true, values };
  const { user, driver } = owned;

  const errors: DriverState['errors'] = {};
  const required: Field[] = ['full_name', 'id_number', 'date_of_birth', 'phone', 'licence_number', 'licence_expiry'];
  if (driver.is_self) required.push('address');
  for (const field of required) if (!values[field]) errors[field] = 'errRequired';
  // Both countries are asked of every new or edited driver; the select offers only known codes.
  if (!isCountryCode(values.nationality)) errors.nationality = 'errRequired';
  if (!isCountryCode(values.licence_country)) errors.licence_country = 'errRequired';

  const today = klDateKey(new Date());
  if (values.date_of_birth && (!DATE.test(values.date_of_birth) || Number.isNaN(Date.parse(values.date_of_birth)) || values.date_of_birth >= today || values.date_of_birth < '1900-01-01')) {
    errors.date_of_birth = 'errDob';
  }
  // Whether the licence lasts until a booking's return is shown on that booking.
  if (values.licence_expiry && (!DATE.test(values.licence_expiry) || Number.isNaN(Date.parse(values.licence_expiry)) || values.licence_expiry < today)) {
    errors.licence_expiry = 'errLicenceExpired';
  }
  if (Object.keys(errors).length > 0) return { errors, values };

  const status = statusAfterChange(driver.status);
  // A permit waiver was for the licence the admin saw: another licence country needs a new decision.
  const waiverCleared = !!driver.permit_waived_at && values.licence_country !== driver.licence_country;
  const waiver = waiverCleared ? { permit_waived_at: null, permit_waived_by: null, permit_waived_reason: null } : {};
  const { data: updated, error } = await createServiceClient()
    .from('drivers')
    .update({ ...values, ...waiver, status, updated_at: new Date().toISOString() })
    .eq('id', driver.id)
    .eq('owner_id', user.id)
    // The status read above must still hold, so a decision made meanwhile is not overwritten.
    .eq('status', driver.status)
    .select('id');
  if (error || !updated?.length) return { generic: true, values };

  // Only which driver changed is recorded; never the identity or licence numbers.
  await audit({
    actor: user,
    action: 'driver.details_saved',
    entityType: 'driver',
    entityId: driver.id,
    ...(waiverCleared ? { metadata: { permit_waiver_cleared: true } } : {}),
  });
  if (status !== driver.status) {
    await audit({ actor: user, action: driver.status === 'approved' ? 'driver.approval_withdrawn' : 'driver.submission_withdrawn', entityType: 'driver', entityId: driver.id });
  }
  refreshDriverPages();
  return { saved: true, values };
}

export type SubmitState = { error?: 'errIncomplete' | 'errLicenceExpired'; generic?: boolean };

/** Sends the driver for review. Checked again on the server against what is actually stored. */
export async function submitDriver(_prev: SubmitState, form: FormData): Promise<SubmitState> {
  const owned = await getOwnedDriver(String(form.get('driver_id') ?? ''));
  if (!owned || !driverEditable(owned.driver, await driverOnActiveRental(owned.driver.id))) return { generic: true };
  const { user, driver } = owned;
  if (driver.status !== 'draft' && driver.status !== 'correction_requested') return { generic: true };
  const db = createServiceClient();
  const { data: docs } = await db.from('documents').select('*').eq('driver_id', driver.id).eq('status', 'active');
  if (
    !driverDetailsComplete(driver) ||
    !driverCountriesComplete(driver) ||
    missingDocuments(driver, (docs ?? []) as DocumentRow[]).length > 0
  ) {
    return { error: 'errIncomplete' };
  }
  if (!driver.licence_expiry || driver.licence_expiry < klDateKey(new Date())) return { error: 'errLicenceExpired' };

  const submittedAt = new Date().toISOString();
  const { data: updated } = await db
    .from('drivers')
    .update({ status: 'submitted', submitted_at: submittedAt, correction_reason: null, updated_at: submittedAt })
    .eq('id', driver.id)
    .eq('owner_id', user.id)
    .eq('status', driver.status)
    .select('id');
  if (!updated?.length) return { generic: true };

  await enqueueEmail({
    dedupeKey: `docs_review:${driver.id}:${submittedAt}`,
    to: 'admin',
    locale: 'ms',
    template: 'admin_documents_review',
    data: { driver: driver.full_name, driver_id: driver.id },
  });
  await audit({ actor: user, action: 'driver.submitted', entityType: 'driver', entityId: driver.id });
  refreshDriverPages();

  // Back to the booking the renter came from, when it is theirs.
  const back = await getOwnedBooking(String(form.get('booking') ?? ''));
  redirect(back ? `/bookings/${back.booking.id}` : `/account/drivers/${driver.id}`);
}
