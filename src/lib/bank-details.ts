import { z } from 'zod';

/** The field of the bank details form that failed, so the form can say which one. */
export type BankField = 'bank_name' | 'account_name' | 'account_no';

export type BankDetails = { bank_name: string; account_name: string; account_no: string };

const Name = (min: number) => z.string().trim().min(min).max(100);

const Schema = z.object({
  bank_name: Name(2),
  account_name: Name(2),
  // Spaces and dashes are how people copy an account number; only the digits are kept, 6 to 20 of them.
  account_no: z
    .string()
    .transform((value) => value.replace(/[\s-]/g, ''))
    .pipe(z.string().regex(/^\d{6,20}$/)),
});

/** Checks what a renter typed as bank details for refunds by bank transfer, and returns the clean values. */
export function parseBankDetails(input: Record<string, unknown>): { ok: true; value: BankDetails } | { ok: false; field: BankField } {
  const parsed = Schema.safeParse({ bank_name: input.bank_name ?? '', account_name: input.account_name ?? '', account_no: input.account_no ?? '' });
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, field: parsed.error.issues[0].path[0] as BankField };
}
