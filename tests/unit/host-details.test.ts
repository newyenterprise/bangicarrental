import { describe, expect, it } from 'vitest';
import { canDecideHost, isHostDecision } from '@/lib/host/applications';
import { HostApplication, HostContact } from '@/lib/host/details';

const valid = {
  legal_name: 'Zainab Binti Ahmad',
  id_number: '900101-14-5555',
  display_name: 'Zainab',
  phone: '012-345 6789',
  address: '12 Jalan Contoh, Bandar Baru Bangi',
  postcode: '43650',
  bank_name: 'Maybank',
  bank_account_name: 'Zainab Binti Ahmad',
  bank_account_no: '1122 3344-55',
};

describe('host details', () => {
  it('accepts an application and keeps only the digits of the MyKad and bank account numbers', () => {
    const parsed = HostApplication.parse(valid);
    expect(parsed.id_number).toBe('900101145555');
    expect(parsed.bank_account_no).toBe('1122334455');
  });

  it.each([
    ['a MyKad number that is not 12 digits', { id_number: '9001011455' }],
    ['a postcode that is not 5 digits', { postcode: '4365' }],
    ['a phone number with letters', { phone: 'call me' }],
    ['a missing legal name', { legal_name: ' ' }],
    ['a bank account number with letters', { bank_account_no: 'ABC12345' }],
  ])('refuses %s', (_label, change) => {
    expect(HostApplication.safeParse({ ...valid, ...change }).success).toBe(false);
  });

  it('lets an approved host change only how they appear and are paid', () => {
    const parsed = HostContact.parse({ ...valid, legal_name: 'Someone Else', id_number: '000000000000', postcode: '99999' });
    expect(Object.keys(parsed).sort()).toEqual(['bank_account_name', 'bank_account_no', 'bank_name', 'display_name', 'phone']);
  });
});

describe('host decisions', () => {
  it.each([
    ['applied', 'approved', true],
    ['suspended', 'approved', true],
    ['approved', 'approved', false],
    ['rejected', 'approved', false],
    ['applied', 'rejected', true],
    ['approved', 'rejected', false],
    ['suspended', 'rejected', false],
    ['approved', 'suspended', true],
    ['applied', 'suspended', false],
    ['rejected', 'suspended', false],
  ] as const)('from %s, %s is allowed: %s', (from, decision, allowed) => {
    expect(canDecideHost(from, decision)).toBe(allowed);
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', '', 'applied'])('does not treat "%s" as a decision', (value) => {
    expect(isHostDecision(value)).toBe(false);
    expect(canDecideHost('applied', value)).toBe(false);
  });
});
