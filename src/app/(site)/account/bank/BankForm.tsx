'use client';

import { useActionState } from 'react';
import { useI18n } from '@/lib/i18n/client';
import type { BankDetails } from '@/lib/bank-details';
import { saveBankDetailsAction, type BankState } from './actions';

export function BankForm({ saved }: { saved: BankDetails | null }) {
  const { d } = useI18n();
  const [state, action, pending] = useActionState<BankState, FormData>(saveBankDetailsAction, {});
  const value = (name: keyof BankDetails) => state.values?.[name] ?? saved?.[name] ?? '';
  const invalid = (error: NonNullable<BankState['error']>) => state.error === error;

  return (
    <form action={action} className="space-y-4" noValidate>
      <div>
        <label className="field-label" htmlFor="bank_name">{d.bank.bankName}</label>
        <input
          id="bank_name"
          name="bank_name"
          type="text"
          required
          autoComplete="off"
          maxLength={100}
          placeholder={d.bank.bankNamePlaceholder}
          defaultValue={value('bank_name')}
          aria-invalid={invalid('errBankName')}
          className="field-input"
        />
      </div>
      <div>
        <label className="field-label" htmlFor="account_name">{d.bank.accountName}</label>
        <input
          id="account_name"
          name="account_name"
          type="text"
          required
          autoComplete="off"
          maxLength={100}
          defaultValue={value('account_name')}
          aria-invalid={invalid('errAccountName')}
          className="field-input"
        />
      </div>
      <div>
        <label className="field-label" htmlFor="account_no">{d.bank.accountNo}</label>
        <input
          id="account_no"
          name="account_no"
          type="text"
          inputMode="numeric"
          required
          autoComplete="off"
          maxLength={40}
          defaultValue={value('account_no')}
          aria-invalid={invalid('errAccountNo')}
          aria-describedby="account_no-hint"
          className="field-input"
        />
        <p id="account_no-hint" className="field-hint">{d.bank.accountNoHint}</p>
      </div>
      {state.error && (
        <p role="alert" className="notice notice-danger font-semibold" data-testid="bank-error">
          {d.bank[state.error]}
        </p>
      )}
      {state.ok && (
        <p role="status" className="notice font-semibold" data-testid="bank-saved">
          {d.bank.saved}
        </p>
      )}
      <button type="submit" className="btn w-full sm:w-auto" disabled={pending}>
        {pending ? d.bank.saving : d.bank.save}
      </button>
    </form>
  );
}
