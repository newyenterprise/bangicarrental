import { z } from 'zod';

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const digitsOnly = (min: number, max: number) =>
  z
    .string()
    .trim()
    .transform((value) => value.replace(/[\s-]/g, ''))
    .pipe(z.string().regex(/^[0-9]+$/).min(min).max(max));

/** What a host can always change about themselves once approved. */
export const HostContactFields = {
  display_name: text(2, 60),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[\d\s-]{7,20}$/)
    .refine((value) => value.replace(/\D/g, '').length >= 7),
  bank_name: text(2, 80),
  bank_account_name: text(2, 120),
  bank_account_no: digitsOnly(5, 20),
};

export const HostContact = z.object(HostContactFields);

/** The application: contact and bank details plus who the person is and where they live. */
export const HostApplication = z.object({
  legal_name: text(2, 120),
  id_number: digitsOnly(12, 12),
  address: text(5, 400),
  postcode: z.string().trim().regex(/^\d{5}$/),
  ...HostContactFields,
});
