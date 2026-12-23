// Zero-dependency ZIP archive builder using CRC-32 and Deflate-raw (with Store fallback).
// Assembles chunks directly into a Blob to avoid large contiguous memory allocations.

const encoder = new TextEncoder();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  if (typeof CompressionStream !== 'function' || bytes.length < 128) return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const buf = await new Response(stream).arrayBuffer();
    const out = new Uint8Array(buf);
    return out.length < bytes.length ? out : null;
  } catch {
    return null;
  }
}

function dosDateTime(input) {
  const d = input instanceof Date ? input : (input !== undefined && input !== null ? new Date(input) : new Date());
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  const year = Math.max(1980, Math.min(2107, safe.getFullYear()));
  const dosTime = (safe.getHours() << 11) | (safe.getMinutes() << 5) | (safe.getSeconds() >> 1);
  const dosDate = ((year - 1980) << 9) | ((safe.getMonth() + 1) << 5) | safe.getDate();
  return { dosTime, dosDate };
}

function normalizeZipPath(path) {
  return String(path ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
}

async function buildZipParts(entries) {
  const parts = [];
  const records = [];
  const seenPaths = new Set();
  let offset = 0;

  for (const entry of entries) {
    const cleanPath = normalizeZipPath(entry.path);
    if (!cleanPath) continue;
    const lower = cleanPath.toLowerCase();
    if (seenPaths.has(lower)) {
      throw new Error(`Duplicate ZIP entry path: ${cleanPath}`);
    }
    seenPaths.add(lower);

    if (records.length >= 0xffff) {
      throw new Error('Archive exceeds 65,534-file standard ZIP limit');
    }

    const nameBytes = encoder.encode(cleanPath);
    if (nameBytes.length > 0xffff) {
      throw new Error(`ZIP entry filename too long: ${cleanPath.slice(0, 60)}`);
    }

    const raw = entry.content instanceof Uint8Array ? entry.content : encoder.encode(String(entry.content ?? ''));
    if (raw.length >= 0xffffffff) {
      throw new Error(`ZIP entry exceeds 4 GB limit: ${cleanPath}`);
    }

    const crc = crc32(raw);
    const compressed = await deflateRaw(raw);
    const method = compressed ? 8 : 0;
    const payload = compressed ?? raw;
    const { dosTime, dosDate } = dosDateTime(entry.date);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed: 2.0
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const localOffset = offset;
    offset += localHeader.length + payload.length;
    if (offset >= 0xffffffff) throw new Error('Archive exceeds 4 GB ZIP limit');

    parts.push(localHeader, payload);
    records.push({ nameBytes, rawLen: raw.length, compLen: payload.length, method, crc, dosTime, dosDate, localOffset });
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const item of records) {
    const cdHeader = new Uint8Array(46 + item.nameBytes.length);
    const cv = new DataView(cdHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 0x0314, true); // Unix + 2.0
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, item.method, true);
    cv.setUint16(12, item.dosTime, true);
    cv.setUint16(14, item.dosDate, true);
    cv.setUint32(16, item.crc, true);
    cv.setUint32(20, item.compLen, true);
    cv.setUint32(24, item.rawLen, true);
    cv.setUint16(28, item.nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0o100644 << 16, true);
    cv.setUint32(42, item.localOffset, true);
    cdHeader.set(item.nameBytes, 46);
    parts.push(cdHeader);
    cdSize += cdHeader.length;
  }

  if (cdOffset + cdSize + 22 >= 0xffffffff) {
    throw new Error('Archive exceeds 4 GB ZIP limit');
  }

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, records.length, true);
  ev.setUint16(10, records.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, 0, true);
  parts.push(eocd);

  return { parts, totalLength: cdOffset + cdSize + 22 };
}

/** Build a ZIP archive as a Uint8Array (primarily for testing). */
export async function buildZipBytes(entries) {
  const { parts, totalLength } = await buildZipParts(entries);
  const out = new Uint8Array(totalLength);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/** Build a ZIP archive Blob ready for download. */
export async function buildZip(entries) {
  const { parts } = await buildZipParts(entries);
  return new Blob(parts, { type: 'application/zip' });
}
