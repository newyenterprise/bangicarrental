/**
 * Removes the metadata a camera or phone writes into a photo (Exif with GPS
 * coordinates, XMP, IPTC, comments, text chunks, content credentials (C2PA),
 * which can repeat the location) before it is published. The
 * picture itself is not decoded or re-encoded: the image data is copied byte
 * for byte. Throws on a file it cannot follow, so the caller can refuse it
 * rather than publish the original. Any other type is returned unchanged.
 */
export function stripImageMetadata(bytes: Uint8Array, mime: string): Uint8Array {
  switch (mime) {
    case 'image/jpeg':
      return stripJpeg(bytes);
    case 'image/png':
      return stripPng(bytes);
    case 'image/webp':
      return stripWebp(bytes);
    default:
      return bytes;
  }
}

class MalformedImage extends Error {
  constructor(what: string) {
    super(`Malformed image: ${what}`);
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const ascii = (b: Uint8Array, start: number, length: number) => String.fromCharCode(...b.subarray(start, start + length));

// ---------------------------------------------------------------------------
// JPEG: a sequence of marker segments. APP1 (Exif, XMP), APP11 (JUMBF boxes:
// content credentials), APP13 (IPTC) and COM are dropped; every other segment, the scan data and the end marker are kept.
// Anything after the end marker (for example extra pictures that phones append)
// is not kept. The one thing kept from Exif is the orientation: a phone stores
// a portrait photo sideways and says so there, so without it the photo would be
// shown on its side. It is written back as a new Exif block holding nothing else.
// ---------------------------------------------------------------------------
const JPEG_DROP = new Set([0xe1, 0xeb, 0xed, 0xfe]);
const EXIF_ORIENTATION_TAG = 0x0112;

/** The Exif orientation (2 to 8) in an APP1 payload, or null when there is none or it is the default (1). */
function exifOrientation(p: Uint8Array): number | null {
  if (p.length < 14 || ascii(p, 0, 6) !== 'Exif\0\0') return null;
  const tiff = 6;
  const order = ascii(p, tiff, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const le = order === 'II';
  const u16 = (at: number) => (le ? p[at] | (p[at + 1] << 8) : (p[at] << 8) | p[at + 1]);
  const u32 = (at: number) => (le ? (p[at] | (p[at + 1] << 8) | (p[at + 2] << 16) | (p[at + 3] << 24)) >>> 0 : ((p[at] << 24) | (p[at + 1] << 16) | (p[at + 2] << 8) | p[at + 3]) >>> 0);
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > p.length) return null;
  const entries = u16(ifd);
  for (let i = 0; i < entries; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > p.length) return null;
    // A SHORT value of count 1 sits in the first two bytes of the value field.
    if (u16(entry) === EXIF_ORIENTATION_TAG && u16(entry + 2) === 3) {
      const value = u16(entry + 8);
      return value >= 2 && value <= 8 ? value : null;
    }
  }
  return null;
}

/** An APP1 segment whose Exif holds only the orientation (big-endian TIFF, one entry in IFD0). */
function orientationSegment(orientation: number): Uint8Array {
  const body = [
    ...[0x45, 0x78, 0x69, 0x66, 0x00, 0x00], // "Exif\0\0"
    ...[0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08], // "MM", 42, IFD0 at offset 8
    ...[0x00, 0x01], // one entry
    ...[0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00], // Orientation, SHORT, 1
    ...[0x00, 0x00, 0x00, 0x00], // no next IFD
  ];
  const length = body.length + 2;
  return Uint8Array.of(0xff, 0xe1, length >> 8, length & 0xff, ...body);
}

function stripJpeg(b: Uint8Array): Uint8Array {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) throw new MalformedImage('JPEG start');
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  let orientationKept = false;
  let pos = 2;
  while (pos < b.length) {
    if (b[pos] !== 0xff) throw new MalformedImage('JPEG marker');
    while (pos < b.length && b[pos] === 0xff) pos++; // fill bytes before a marker
    if (pos >= b.length) throw new MalformedImage('JPEG end');
    const marker = b[pos];
    pos++;
    if (marker === 0xd9) {
      parts.push(Uint8Array.of(0xff, 0xd9));
      return concat(parts);
    }
    // Markers that stand alone, without a length.
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      parts.push(Uint8Array.of(0xff, marker));
      continue;
    }
    if (pos + 2 > b.length) throw new MalformedImage('JPEG segment length');
    const length = (b[pos] << 8) | b[pos + 1];
    if (length < 2 || pos + length > b.length) throw new MalformedImage('JPEG segment length');
    if (!JPEG_DROP.has(marker)) parts.push(Uint8Array.of(0xff, marker), b.subarray(pos, pos + length));
    else if (marker === 0xe1 && !orientationKept) {
      const orientation = exifOrientation(b.subarray(pos + 2, pos + length));
      if (orientation !== null) {
        parts.push(orientationSegment(orientation));
        orientationKept = true;
      }
    }
    pos += length;
    if (marker === 0xda) {
      // Entropy-coded scan data runs to the next marker: 0xFF followed by
      // anything but a stuffed zero or a restart marker.
      let end = pos;
      while (end < b.length && !(b[end] === 0xff && end + 1 < b.length && b[end + 1] !== 0x00 && !(b[end + 1] >= 0xd0 && b[end + 1] <= 0xd7))) end++;
      parts.push(b.subarray(pos, end));
      pos = end;
    }
  }
  // A file cut short after its scan data: keep what there is.
  return concat(parts);
}

// ---------------------------------------------------------------------------
// PNG: the signature and a list of chunks (length, type, data, CRC). The
// ancillary text, Exif, time and content-credential (caBX) chunks are dropped. Nothing after IEND is kept.
// ---------------------------------------------------------------------------
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME', 'caBX']);

function stripPng(b: Uint8Array): Uint8Array {
  if (b.length < 8 || PNG_SIGNATURE.some((v, i) => b[i] !== v)) throw new MalformedImage('PNG signature');
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  let pos = 8;
  while (pos + 8 <= b.length) {
    const length = ((b[pos] << 24) >>> 0) + (b[pos + 1] << 16) + (b[pos + 2] << 8) + b[pos + 3];
    const type = ascii(b, pos + 4, 4);
    const end = pos + 12 + length;
    if (end > b.length) throw new MalformedImage('PNG chunk length');
    if (!PNG_DROP.has(type)) parts.push(b.subarray(pos, end));
    pos = end;
    if (type === 'IEND') return concat(parts);
  }
  throw new MalformedImage('PNG end');
}

// ---------------------------------------------------------------------------
// WebP: a RIFF container of chunks (fourcc, little-endian size, data padded to
// an even length). EXIF, XMP and content-credential (C2PA) chunks are dropped, the VP8X header no longer
// claims them, and the RIFF size is rewritten.
// ---------------------------------------------------------------------------
const WEBP_DROP = new Set(['EXIF', 'XMP ', 'C2PA']);
const VP8X_EXIF_FLAG = 0x08;
const VP8X_XMP_FLAG = 0x04;

const readU32le = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

function stripWebp(b: Uint8Array): Uint8Array {
  if (b.length < 12 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') throw new MalformedImage('WebP header');
  const riffEnd = 8 + readU32le(b, 4);
  if (riffEnd > b.length || riffEnd < 12) throw new MalformedImage('WebP size');
  const parts: Uint8Array[] = [];
  let pos = 12;
  while (pos < riffEnd) {
    if (pos + 8 > riffEnd) throw new MalformedImage('WebP chunk header');
    const fourcc = ascii(b, pos, 4);
    const size = readU32le(b, pos + 4);
    const dataEnd = pos + 8 + size;
    if (dataEnd > riffEnd) throw new MalformedImage('WebP chunk size');
    // The padding byte of an odd-sized chunk; tolerate a writer that left off the last one.
    const end = Math.min(dataEnd + (size & 1), riffEnd);
    if (!WEBP_DROP.has(fourcc)) {
      const chunk = b.slice(pos, end);
      if (fourcc === 'VP8X' && size >= 1) chunk[8] &= ~(VP8X_EXIF_FLAG | VP8X_XMP_FLAG);
      parts.push(chunk);
    }
    pos = end;
  }
  const body = concat(parts);
  const out = new Uint8Array(12 + body.length);
  out.set(b.subarray(0, 12));
  out.set(body, 12);
  const riffSize = out.length - 8;
  out[4] = riffSize & 0xff;
  out[5] = (riffSize >>> 8) & 0xff;
  out[6] = (riffSize >>> 16) & 0xff;
  out[7] = (riffSize >>> 24) & 0xff;
  return out;
}
