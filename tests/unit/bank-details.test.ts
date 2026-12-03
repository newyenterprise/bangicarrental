import { describe, expect, it } from 'vitest';
import { parseBankDetails } from '@/lib/bank-details';

const valid = { bank_name: 'Maybank', account_name: 'Aina Binti Ali', account_no: '1234 5678-9012' };

describe('parseBankDetails', () => {
  it('keeps only the digits of an account number typed with spaces and dashes', () => {
    expect(parseBankDetails(valid)).toEqual({ ok: true, value: { bank_name: 'Maybank', account_name: 'Aina Binti Ali', account_no: '123456789012' } });
  });

  it('trims the names', () => {
    expect(parseBankDetails({ ...valid, bank_name: '  CIMB  ', account_name: ' Aina ' })).toMatchObject({ ok: true, value: { bank_name: 'CIMB', account_name: 'Aina' } });
  });

  it('accepts 6 and 20 digits and refuses 5 and 21', () => {
    expect(parseBankDetails({ ...valid, account_no: '123456' }).ok).toBe(true);
    expect(parseBankDetails({ ...valid, account_no: '1'.repeat(20) }).ok).toBe(true);
    expect(parseBankDetails({ ...valid, account_no: '12345' })).toEqual({ ok: false, field: 'account_no' });
    expect(parseBankDetails({ ...valid, account_no: '1'.repeat(21) })).toEqual({ ok: false, field: 'account_no' });
  });

  it('refuses an account number with anything but digits, spaces and dashes', () => {
    for (const account_no of ['12345678A', '1234.5678', '+60123456789', '12 34 5', '', '----']) {
      expect(parseBankDetails({ ...valid, account_no }), account_no).toEqual({ ok: false, field: 'account_no' });
    }
  });

  it('says which field is missing', () => {
    expect(parseBankDetails({ ...valid, bank_name: ' ' })).toEqual({ ok: false, field: 'bank_name' });
    expect(parseBankDetails({ ...valid, account_name: '' })).toEqual({ ok: false, field: 'account_name' });
    expect(parseBankDetails({})).toEqual({ ok: false, field: 'bank_name' });
  });

  it('refuses a name over 100 characters', () => {
    expect(parseBankDetails({ ...valid, account_name: 'A'.repeat(101) })).toEqual({ ok: false, field: 'account_name' });
  });
});
