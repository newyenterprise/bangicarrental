import { describe, expect, it } from 'vitest';
import { isCloudflareIp } from '@/lib/cloudflare-ips';
import { clientKey, takeToken } from '@/lib/rate-limit';

describe('takeToken', () => {
  it('lets 30 requests through in a window and refuses the 31st', () => {
    for (let i = 0; i < 30; i += 1) expect(takeToken('a', 30, 60_000, 1_000)).toBe(true);
    expect(takeToken('a', 30, 60_000, 1_000)).toBe(false);
  });

  it('counts each key on its own', () => {
    for (let i = 0; i < 30; i += 1) takeToken('b', 30, 60_000, 1_000);
    expect(takeToken('b', 30, 60_000, 1_000)).toBe(false);
    expect(takeToken('c', 30, 60_000, 1_000)).toBe(true);
  });

  it('starts a new window once the old one has run out', () => {
    for (let i = 0; i < 31; i += 1) takeToken('d', 30, 60_000, 1_000);
    expect(takeToken('d', 30, 60_000, 60_999)).toBe(false);
    expect(takeToken('d', 30, 60_000, 61_000)).toBe(true);
  });

  it('keeps at most 10 000 keys and drops the oldest', () => {
    takeToken('oldest', 1, 60_000_000, 1);
    expect(takeToken('oldest', 1, 60_000_000, 2)).toBe(false);
    for (let i = 0; i < 10_000; i += 1) takeToken(`k${i}`, 1, 60_000_000, 3);
    // "oldest" was dropped, so it gets a fresh allowance.
    expect(takeToken('oldest', 1, 60_000_000, 4)).toBe(true);
  });
});

describe('clientKey', () => {
  const key = (headers: Record<string, string>) => clientKey(new Headers(headers));
  const EDGE = '104.16.1.1';

  it('through Cloudflare: keys on the visitor in cf-connecting-ip when the last x-forwarded-for hop (the peer) is a Cloudflare edge', () => {
    expect(key({ 'x-forwarded-for': EDGE, 'cf-connecting-ip': '203.0.113.9' })).toBe('203.0.113.9');
    expect(key({ 'x-forwarded-for': `9.9.9.9, 1.2.3.4, ${EDGE}`, 'cf-connecting-ip': '203.0.113.9' })).toBe('203.0.113.9');
    expect(key({ 'x-forwarded-for': '2606:4700::1', 'cf-connecting-ip': '2001:db8::7' })).toBe('2001:db8::7');
    expect(key({ 'x-forwarded-for': `::ffff:${EDGE}`, 'cf-connecting-ip': '203.0.113.9' })).toBe('203.0.113.9');
  });

  it('through Cloudflare: a forged x-real-ip, or forged first x-forwarded-for hops, change nothing', () => {
    const real = { 'x-forwarded-for': `${EDGE}`, 'cf-connecting-ip': '203.0.113.9' };
    expect(key({ ...real, 'x-real-ip': '1.2.3.4' })).toBe('203.0.113.9');
    expect(key({ ...real, 'x-real-ip': '5.6.7.8' })).toBe('203.0.113.9');
    expect(key({ 'x-forwarded-for': `1.2.3.4, ${EDGE}`, 'x-real-ip': '1.2.3.4', 'cf-connecting-ip': '203.0.113.9' })).toBe('203.0.113.9');
    // Without a visitor header the peer, the Cloudflare edge, is the key.
    expect(key({ 'x-forwarded-for': `1.2.3.4, ${EDGE}`, 'x-real-ip': '1.2.3.4' })).toBe(EDGE);
  });

  it('direct connection: a forged cf-connecting-ip is not believed, the last hop is the key', () => {
    expect(key({ 'x-forwarded-for': '203.0.113.50', 'cf-connecting-ip': '198.51.100.1' })).toBe('203.0.113.50');
    expect(key({ 'x-forwarded-for': '203.0.113.50', 'cf-connecting-ip': '198.51.100.2', 'x-real-ip': EDGE })).toBe('203.0.113.50');
    expect(key({ 'x-forwarded-for': `${EDGE}, 203.0.113.50`, 'cf-connecting-ip': '198.51.100.3' })).toBe('203.0.113.50');
  });

  it('ignores forged first x-forwarded-for hops', () => {
    expect(key({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8,  198.51.100.8 ' })).toBe('198.51.100.8');
    expect(key({ 'x-forwarded-for': 'spoofed, 198.51.100.8' })).toBe(key({ 'x-forwarded-for': 'other, 198.51.100.8' }));
  });

  it('never lets x-real-ip override a present x-forwarded-for', () => {
    expect(key({ 'x-forwarded-for': '198.51.100.8', 'x-real-ip': '1.2.3.4' })).toBe('198.51.100.8');
    expect(key({ 'x-forwarded-for': '198.51.100.8', 'x-real-ip': EDGE, 'cf-connecting-ip': '198.51.100.1' })).toBe('198.51.100.8');
  });

  it('with no x-forwarded-for at all (local development, tests) uses x-real-ip, as the peer', () => {
    expect(key({ 'x-real-ip': '198.51.100.7' })).toBe('198.51.100.7');
    expect(key({ 'x-real-ip': EDGE, 'cf-connecting-ip': '203.0.113.9' })).toBe('203.0.113.9');
    expect(key({ 'x-real-ip': '198.51.100.7', 'cf-connecting-ip': '203.0.113.9' })).toBe('198.51.100.7');
    // A visitor header with no peer at all is not believed.
    expect(key({ 'cf-connecting-ip': '198.51.100.1' })).toBe('unknown');
  });

  it('gives one shared key with no address at all, and never more than 64 characters', () => {
    expect(key({})).toBe('unknown');
    expect(key({ 'x-real-ip': '  ', 'cf-connecting-ip': '  ', 'x-forwarded-for': ' , ' })).toBe('unknown');
    expect(key({ 'x-forwarded-for': EDGE, 'cf-connecting-ip': 'x'.repeat(100) })).toHaveLength(64);
    expect(key({ 'x-forwarded-for': 'y'.repeat(100) })).toHaveLength(64);
    expect(key({ 'x-real-ip': 'y'.repeat(100) })).toHaveLength(64);
  });
});

describe('isCloudflareIp', () => {
  it('knows the first and last address of an IPv4 range, and the ones just outside', () => {
    expect(isCloudflareIp('173.245.48.0')).toBe(true);
    expect(isCloudflareIp('173.245.63.255')).toBe(true);
    expect(isCloudflareIp('173.245.47.255')).toBe(false);
    expect(isCloudflareIp('173.245.64.0')).toBe(false);
    expect(isCloudflareIp('104.16.0.0')).toBe(true);
    expect(isCloudflareIp('104.23.255.255')).toBe(true);
    expect(isCloudflareIp('104.24.0.0')).toBe(true);
    expect(isCloudflareIp('104.27.255.255')).toBe(true);
    expect(isCloudflareIp('104.28.0.0')).toBe(false);
    expect(isCloudflareIp('104.15.255.255')).toBe(false);
    expect(isCloudflareIp('162.158.0.0')).toBe(true);
    expect(isCloudflareIp('162.159.255.255')).toBe(true);
    expect(isCloudflareIp('162.160.0.0')).toBe(false);
    expect(isCloudflareIp('131.0.72.0')).toBe(true);
    expect(isCloudflareIp('131.0.75.255')).toBe(true);
    expect(isCloudflareIp('131.0.76.0')).toBe(false);
    expect(isCloudflareIp('198.41.128.0')).toBe(true);
    expect(isCloudflareIp('198.41.255.255')).toBe(true);
    expect(isCloudflareIp('198.42.0.0')).toBe(false);
  });

  it('knows every IPv4 range by its first address', () => {
    const firsts = ['173.245.48.0', '103.21.244.0', '103.22.200.0', '103.31.4.0', '141.101.64.0', '108.162.192.0', '190.93.240.0', '188.114.96.0', '197.234.240.0', '198.41.128.0', '162.158.0.0', '104.16.0.0', '104.24.0.0', '172.64.0.0', '131.0.72.0'];
    for (const ip of firsts) expect(isCloudflareIp(ip), ip).toBe(true);
    expect(isCloudflareIp('172.71.255.255')).toBe(true);
    expect(isCloudflareIp('172.72.0.0')).toBe(false);
    expect(isCloudflareIp('203.0.113.9')).toBe(false);
    expect(isCloudflareIp('8.8.8.8')).toBe(false);
  });

  it('knows IPv6 ranges, inside and just outside', () => {
    expect(isCloudflareIp('2606:4700::')).toBe(true);
    expect(isCloudflareIp('2606:4700:ffff:ffff:ffff:ffff:ffff:ffff')).toBe(true);
    expect(isCloudflareIp('2606:4701::')).toBe(false);
    expect(isCloudflareIp('2606:46ff:ffff:ffff:ffff:ffff:ffff:ffff')).toBe(false);
    expect(isCloudflareIp('2400:cb00::1')).toBe(true);
    expect(isCloudflareIp('2400:cb01::1')).toBe(false);
    // 2a06:98c0::/29 covers 2a06:98c0 to 2a06:98c7.
    expect(isCloudflareIp('2a06:98c7:ffff::1')).toBe(true);
    expect(isCloudflareIp('2a06:98c8::')).toBe(false);
    expect(isCloudflareIp('2a06:98bf:ffff::')).toBe(false);
    for (const ip of ['2803:f800::1', '2405:b500::1', '2405:8100::1', '2c0f:f248::1']) expect(isCloudflareIp(ip), ip).toBe(true);
    expect(isCloudflareIp('2001:db8::1')).toBe(false);
    expect(isCloudflareIp('::1')).toBe(false);
    expect(isCloudflareIp('2606:4700:0:0:0:0:0:1')).toBe(true);
    expect(isCloudflareIp('2606:4700::104.16.1.1')).toBe(true);
  });

  it('reads an IPv4-mapped IPv6 address as its IPv4 address', () => {
    expect(isCloudflareIp('::ffff:104.16.1.1')).toBe(true);
    expect(isCloudflareIp('::FFFF:104.16.1.1')).toBe(true);
    expect(isCloudflareIp('::ffff:6810:101')).toBe(true);
    expect(isCloudflareIp('::ffff:203.0.113.9')).toBe(false);
    expect(isCloudflareIp('::ffff:104.28.0.0')).toBe(false);
  });

  it('says no to anything that is not an address', () => {
    for (const bad of ['', ' ', 'unknown', 'cloudflare', '104.16.1', '104.16.1.1.1', '104.16.1.256', '104.16.1.-1', '104.16.01.1', '104.16.1.1/32', '1.2.3.4, 104.16.1.1', '2606:4700:::1', '2606:4700::g', '2606:4700::1::2', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '12345::', '::ffff:104.16.1', '104.16.1.1%eth0', '[2606:4700::1]']) {
      expect(isCloudflareIp(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isCloudflareIp(undefined as unknown as string)).toBe(false);
    expect(isCloudflareIp(null as unknown as string)).toBe(false);
  });

  it('tolerates spaces around an address', () => {
    expect(isCloudflareIp(' 104.16.1.1 ')).toBe(true);
  });
});
