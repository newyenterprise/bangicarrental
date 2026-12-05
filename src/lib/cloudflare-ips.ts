/**
 * Cloudflare's published address ranges, copied on 2026-12-05 from https://www.cloudflare.com/ips-v4 and
 * https://www.cloudflare.com/ips-v6. A request that came through Cloudflare reaches us from one of these addresses, so
 * only then is its `cf-connecting-ip` header Cloudflare's own word for who the visitor is (see clientKey). Refresh the
 * lists if Cloudflare publishes new ranges: an address missing here only means the limits count that visitor by the
 * Cloudflare address instead, which is safe but lumps visitors together.
 */
const IPV4 = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20',
  '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];
const IPV6 = ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];

/** Dotted decimal to a 32-bit number; null when it is not exactly four numbers from 0 to 255. */
function parseIPv4(text: string): number | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/** An IPv6 address (with "::" and an IPv4 tail allowed) to a 128-bit number; null when it is not one. */
function parseIPv6(text: string): bigint | null {
  let address = text;
  const lastColon = address.lastIndexOf(':');
  if (address.includes('.')) {
    const v4 = parseIPv4(address.slice(lastColon + 1));
    if (v4 === null) return null;
    address = `${address.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string) => (part === '' ? [] : part.split(':'));
  const left = groups(halves[0]);
  const right = halves.length === 2 ? groups(halves[1]) : [];
  const all = [...left, ...right];
  if (!all.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return null;
  if (halves.length === 2 ? all.length > 7 : all.length !== 8) return null;
  const full = [...left, ...Array<string>(8 - all.length).fill('0'), ...right];
  return full.reduce((value, group) => (value << BigInt(16)) | BigInt(parseInt(group, 16)), BigInt(0));
}

const cidr = (text: string) => {
  const [base, length] = text.split('/');
  return { base, length: Number(length) };
};

const V4 = IPV4.map((range) => {
  const { base, length } = cidr(range);
  return { base: parseIPv4(base)!, shift: 32 - length };
});
const V6 = IPV6.map((range) => {
  const { base, length } = cidr(range);
  return { base: parseIPv6(base)!, shift: BigInt(128 - length) };
});

const inV4 = (address: number) => V4.some((range) => Math.floor(address / 2 ** range.shift) === Math.floor(range.base / 2 ** range.shift));
const MAPPED_PREFIX = BigInt('0xffff');

/**
 * Whether `ip` is an address Cloudflare connects from: an IPv4 or IPv6 address inside one of its ranges, or an
 * IPv4-mapped IPv6 address (`::ffff:104.16.1.1`) of one. Anything that is not an address is not Cloudflare.
 */
export function isCloudflareIp(ip: string): boolean {
  if (typeof ip !== 'string') return false;
  const text = ip.trim();
  const v4 = parseIPv4(text);
  if (v4 !== null) return inV4(v4);
  if (!text.includes(':')) return false;
  const v6 = parseIPv6(text);
  if (v6 === null) return false;
  // ::ffff:a.b.c.d is the IPv4 address a.b.c.d reached through an IPv6 socket.
  if (v6 >> BigInt(32) === MAPPED_PREFIX) return inV4(Number(v6 & BigInt(0xffffffff)));
  return V6.some((range) => v6 >> range.shift === range.base >> range.shift);
}
