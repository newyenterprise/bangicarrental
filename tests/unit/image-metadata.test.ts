import { describe, expect, it } from 'vitest';
import { stripImageMetadata } from '@/lib/image-metadata';
import { sniffFile } from '@/lib/storage';

const bytes = (...parts: (number[] | string | Uint8Array)[]) =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...Buffer.from(p, 'latin1')] : [...p])));
const text = (b: Uint8Array) => Buffer.from(b).toString('latin1');
const u16be = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u32be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u32le = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];

// JPEG segment: marker, big-endian length (counting itself), payload.
const seg = (marker: number, payload: number[] | string | Uint8Array) => {
  const body = bytes(payload);
  return bytes([0xff, marker], u16be(body.length + 2), body);
};

describe('stripImageMetadata: JPEG', () => {
  const soi = bytes([0xff, 0xd8]);
  const app0 = seg(0xe0, bytes('JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0]));
  const exif = seg(0xe1, 'Exif\0\0GPS-SECRET-MARKER 3.0000N 101.7800E');
  const xmp = seg(0xe1, 'http://ns.adobe.com/xap/1.0/\0XMP-SECRET-MARKER');
  const icc = seg(0xe2, 'ICC_PROFILE\0\x01\x01profile-bytes');
  const iptc = seg(0xed, 'Photoshop 3.0\0IPTC-SECRET-MARKER');
  const comment = seg(0xfe, 'COMMENT-SECRET-MARKER');
  const dqt = seg(0xdb, [0, ...Array.from({ length: 64 }, (_, i) => i + 1)]);
  const sof = seg(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
  const dht = seg(0xc4, [0, 1, ...Array(15).fill(0), 0]);
  const sos = seg(0xda, [1, 1, 0, 0, 0x3f, 0]);
  // Scan data with a stuffed 0xFF00 and a restart marker inside it.
  const scan = bytes([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0x78]);
  const eoi = bytes([0xff, 0xd9]);
  const photo = bytes(soi, app0, exif, icc, xmp, iptc, comment, dqt, sof, dht, sos, scan, eoi, 'APPENDED-SECRET-MARKER');

  it('drops Exif, XMP, IPTC and comments and keeps every other segment and the scan data byte for byte', () => {
    const out = stripImageMetadata(photo, 'image/jpeg');
    for (const marker of ['GPS-SECRET', 'XMP-SECRET', 'IPTC-SECRET', 'COMMENT-SECRET', 'APPENDED-SECRET']) {
      expect(text(out)).not.toContain(marker);
    }
    expect(out).toEqual(bytes(soi, app0, icc, dqt, sof, dht, sos, scan, eoi));
    expect(sniffFile(out, false)).toEqual({ mime: 'image/jpeg', ext: 'jpg' });
  });

  it('keeps only the orientation of a phone photo, so a portrait photo is not shown on its side', () => {
    // Little-endian Exif as phones write it: IFD0 with Orientation = 6 and a pointer to GPS data.
    const le16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
    const le32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
    const entry = (tag: number, type: number, count: number, value: number[]) => [...le16(tag), ...le16(type), ...le32(count), ...value];
    const tiff = bytes(
      'II', le16(42), le32(8),
      le16(2),
      entry(0x0112, 3, 1, [6, 0, 0, 0]),
      entry(0x8825, 4, 1, le32(38)),
      le32(0),
      'GPS-SECRET-MARKER 3.0000N 101.7800E',
    );
    const phone = bytes(soi, app0, seg(0xe1, bytes('Exif\0\0', tiff)), dqt, sof, dht, sos, scan, eoi);
    const out = stripImageMetadata(phone, 'image/jpeg');
    expect(text(out)).not.toContain('GPS-SECRET');
    const orientationOnly = seg(0xe1, bytes('Exif\0\0', 'MM', [0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]));
    expect(out).toEqual(bytes(soi, app0, orientationOnly, dqt, sof, dht, sos, scan, eoi));
    // The default orientation needs no Exif at all.
    const upright = bytes(soi, app0, seg(0xe1, bytes('Exif\0\0', 'MM', [0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0])), sos, scan, eoi);
    expect(stripImageMetadata(upright, 'image/jpeg')).toEqual(bytes(soi, app0, sos, scan, eoi));
  });

  it('drops content credentials (C2PA in APP11 segments), which can carry a location', () => {
    // A JUMBF box in APP11, as content-credential tools write it, split over two segments.
    const c2pa = (part: number) => seg(0xeb, bytes('JP', [0, part, 0, 0, 0, 1], 'jumb', 'c2pa', 'C2PA-SECRET-MARKER stds.exif:GPSLatitude 3.0000N'));
    const credited = bytes(soi, app0, c2pa(1), c2pa(2), dqt, sof, dht, sos, scan, eoi);
    const out = stripImageMetadata(credited, 'image/jpeg');
    expect(text(out)).not.toContain('C2PA-SECRET');
    expect(out).toEqual(bytes(soi, app0, dqt, sof, dht, sos, scan, eoi));
  });

  it('refuses a segment that runs past the end of the file', () => {
    const cut = bytes(soi, app0, [0xff, 0xe1, 0x40, 0x00], 'Exif\0\0GPS');
    expect(() => stripImageMetadata(cut, 'image/jpeg')).toThrow(/Malformed/);
    expect(() => stripImageMetadata(bytes(soi, [0x00, 0x01]), 'image/jpeg')).toThrow(/Malformed/);
  });
});

// PNG chunk: big-endian length, type, data, CRC (not checked by the stripper).
const chunk = (type: string, data: number[] | string | Uint8Array) => {
  const body = bytes(data);
  return bytes(u32be(body.length), type, body, [0xde, 0xad, 0xbe, 0xef]);
};

describe('stripImageMetadata: PNG', () => {
  const signature = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = chunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const exif = chunk('eXIf', 'MM\0*GPS-SECRET-MARKER');
  const textChunk = chunk('tEXt', 'Comment\0TEXT-SECRET-MARKER');
  const ztxt = chunk('zTXt', 'Author\0\0ZTXT-SECRET-MARKER');
  const itxt = chunk('iTXt', 'XML:com.adobe.xmp\0\0\0\0\0ITXT-SECRET-MARKER');
  const time = chunk('tIME', [0x07, 0xea, 12, 3, 10, 0, 0]);
  const iccp = chunk('iCCP', 'icc\0\0profile');
  const idat = chunk('IDAT', [0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
  const iend = chunk('IEND', []);
  const photo = bytes(signature, ihdr, exif, iccp, textChunk, ztxt, itxt, time, idat, iend);

  it('drops the Exif, text and time chunks and keeps the signature and every other chunk byte for byte', () => {
    const out = stripImageMetadata(photo, 'image/png');
    for (const marker of ['GPS-SECRET', 'TEXT-SECRET', 'ZTXT-SECRET', 'ITXT-SECRET', 'tIME']) {
      expect(text(out)).not.toContain(marker);
    }
    expect(out).toEqual(bytes(signature, ihdr, iccp, idat, iend));
    expect(sniffFile(out, false)).toEqual({ mime: 'image/png', ext: 'png' });
  });

  it('drops the content-credential chunk (caBX)', () => {
    const cabx = chunk('caBX', bytes('jumb', 'c2pa', 'CABX-SECRET-MARKER stds.exif:GPSLatitude'));
    const out = stripImageMetadata(bytes(signature, ihdr, cabx, idat, iend), 'image/png');
    expect(text(out)).not.toContain('CABX-SECRET');
    expect(out).toEqual(bytes(signature, ihdr, idat, iend));
  });

  it('refuses a chunk that runs past the end and a file with no end chunk', () => {
    expect(() => stripImageMetadata(bytes(signature, ihdr, u32be(500), 'IDAT', [1, 2, 3]), 'image/png')).toThrow(/Malformed/);
    expect(() => stripImageMetadata(bytes(signature, ihdr, idat), 'image/png')).toThrow(/Malformed/);
  });
});

// WebP chunk: fourcc, little-endian size, data, a padding byte when the size is odd.
const riffChunk = (fourcc: string, data: number[] | string | Uint8Array) => {
  const body = bytes(data);
  return bytes(fourcc, u32le(body.length), body, body.length % 2 ? [0] : []);
};
const riff = (...chunks: Uint8Array[]) => {
  const body = bytes(...chunks);
  return bytes('RIFF', u32le(body.length + 4), 'WEBP', body);
};

describe('stripImageMetadata: WebP', () => {
  const ALPHA = 0x10;
  const EXIF = 0x08;
  const XMP = 0x04;
  const vp8x = (flags: number) => riffChunk('VP8X', [flags, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const iccp = riffChunk('ICCP', 'profile');
  const vp8 = riffChunk('VP8 ', [0x30, 0x01, 0x00, 0x9d, 0x01]); // odd size, padded
  const exif = riffChunk('EXIF', 'MM\0*GPS-SECRET-MARKER!'); // odd size, padded
  const xmp = riffChunk('XMP ', '<x:xmpmeta>XMP-SECRET-MARKER</x:xmpmeta>');
  const photo = riff(vp8x(ALPHA | EXIF | XMP), iccp, vp8, exif, xmp);

  it('drops the EXIF and XMP chunks, clears their flags in VP8X and rewrites the RIFF size', () => {
    const out = stripImageMetadata(photo, 'image/webp');
    expect(text(out)).not.toContain('GPS-SECRET');
    expect(text(out)).not.toContain('XMP-SECRET');
    expect(out).toEqual(riff(vp8x(ALPHA), iccp, vp8));
    // The image data chunk is unchanged and the RIFF size matches the file.
    expect(text(out)).toContain(text(vp8));
    expect(out[4] | (out[5] << 8) | (out[6] << 16) | (out[7] << 24)).toBe(out.length - 8);
    expect(sniffFile(out, false)).toEqual({ mime: 'image/webp', ext: 'webp' });
  });

  it('drops content-credential chunks (C2PA)', () => {
    const c2pa = riffChunk('C2PA', bytes('jumb', 'c2pa', 'C2PA-SECRET-MARKER stds.exif:GPSLatitude!')); // odd size, padded
    const out = stripImageMetadata(riff(vp8x(ALPHA), iccp, vp8, c2pa), 'image/webp');
    expect(text(out)).not.toContain('C2PA-SECRET');
    expect(out).toEqual(riff(vp8x(ALPHA), iccp, vp8));
    expect(out[4] | (out[5] << 8) | (out[6] << 16) | (out[7] << 24)).toBe(out.length - 8);
  });

  it('leaves a simple WebP with no metadata as it was', () => {
    const simple = riff(vp8);
    expect(stripImageMetadata(simple, 'image/webp')).toEqual(simple);
  });

  it('refuses a chunk that runs past the end of the file', () => {
    const broken = bytes('RIFF', u32le(30), 'WEBP', 'VP8 ', u32le(100), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(() => stripImageMetadata(broken, 'image/webp')).toThrow(/Malformed/);
    expect(() => stripImageMetadata(bytes('RIFF', u32le(5000), 'WEBP'), 'image/webp')).toThrow(/Malformed/);
  });
});

describe('stripImageMetadata: other files', () => {
  it('returns a type it does not know unchanged', () => {
    const pdf = bytes('%PDF-1.7 GPS-SECRET-MARKER');
    expect(stripImageMetadata(pdf, 'application/pdf')).toBe(pdf);
  });
});
