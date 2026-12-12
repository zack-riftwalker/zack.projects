import { HTML_UPLOAD_NAME } from './transform';

/**
 * Sending a file to Eitaa as a document, with fallbacks: Eitaa has lately refused some files (e.g. .html) by type.
 * docVariants lists the ways to try, in order (stated MIME → octet-stream → text/plain → no force_file; for .html the
 * stated MIME → .html.txt);
 * the first that Eitaa accepts wins. zipOne makes a «stored» (uncompressed) zip of one file (used by /mirror_debug).
 */

export interface DocVariant {
  label: string;
  mime: string;
  name: string;
  /** flags.4 force_file: keep it a file (no media conversion) */
  force: boolean;
  zip?: boolean;
  /** inputFile.name when it differs from name */
  upName?: string;
  /** no documentAttributeFilename (Eitaa then shows it as «file»; the name goes in the caption) */
  noAttr?: boolean;
}

const MIME: Record<string, string> = {
  html: 'text/html', htm: 'text/html', txt: 'text/plain', pdf: 'application/pdf', zip: 'application/zip', json: 'application/json',
  csv: 'text/csv', xml: 'application/xml', js: 'text/javascript', css: 'text/css', apk: 'application/vnd.android.package-archive',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed', mp3: 'audio/mpeg', mp4: 'video/mp4', jpg: 'image/jpeg', png: 'image/png',
};

export const extOf = (name: string): string => (/\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1] ?? '').toLowerCase();

export function docVariants(fileName: string, mime?: string): DocVariant[] {
  const ext = extOf(fileName);
  const stated = mime || MIME[ext] || 'application/octet-stream';
  const list: DocVariant[] = [];
  if (ext === 'html' || ext === 'htm') {
    // Eitaa refuses any upload named .html/.htm (MEDIA_EMPTY16) whatever the MIME, md5 or part call. /mirror_debug
    // html2: it takes text/html uploaded as «file.txt» with no filename attribute, and opens it as HTML (H4); else
    // the same bytes named .html.txt pass as plain text (rename it back to open it in a browser).
    list.push(
      { label: 'text/html, no file name', mime: 'text/html', name: fileName, force: true, upName: HTML_UPLOAD_NAME, noAttr: true },
      { label: '.' + ext + '.txt', mime: 'text/plain', name: fileName + '.txt', force: true },
    );
  } else {
    list.push({ label: stated, mime: stated, name: fileName, force: true },
      { label: 'application/octet-stream', mime: 'application/octet-stream', name: fileName, force: true },
      { label: 'text/plain', mime: 'text/plain', name: fileName, force: true },
      { label: stated + ' without force_file', mime: stated, name: fileName, force: false },
    );
  }
  // no zipped fallback: Eitaa refuses a .zip too (MEDIA_EMPTY17)
  const seen = new Set<string>();
  return list.filter((v) => {
    const k = v.mime + '|' + v.name + '|' + v.force + '|' + !!v.zip + '|' + (v.upName ?? '') + '|' + !!v.noAttr;
    return !seen.has(k) && !!seen.add(k);
  });
}

/** inputMediaUploadedDocument for an uploaded file and a variant. */
export function docMedia(v: DocVariant, file: Record<string, unknown>): Record<string, unknown> {
  return { _: 'inputMediaUploadedDocument', flags: v.force ? 16 : 0, file, mime_type: v.mime, attributes: v.noAttr ? [] : [{ _: 'documentAttributeFilename', file_name: v.name }] };
}

let CRC_TABLE: Uint32Array | undefined;
export function crc32(data: Uint8Array): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A zip archive holding one file, uncompressed (method 0), UTF-8 name. */
export function zipOne(name: string, data: Uint8Array): Uint8Array {
  const n = new TextEncoder().encode(name);
  const crc = crc32(data);
  const out = new Uint8Array(30 + n.length + data.length + 46 + n.length + 22);
  const v = new DataView(out.buffer);
  let o = 0;
  const head = (sig: number, central: boolean) => {
    v.setUint32(o, sig, true); o += 4;
    if (central) { v.setUint16(o, 20, true); o += 2; } // version made by
    v.setUint16(o, 20, true); o += 2; // version needed
    v.setUint16(o, 0x0800, true); o += 2; // UTF-8 name
    v.setUint16(o, 0, true); o += 2; // stored
    v.setUint16(o, 0, true); o += 2; // time
    v.setUint16(o, 0x21, true); o += 2; // date 1980-01-01
    v.setUint32(o, crc, true); o += 4;
    v.setUint32(o, data.length, true); o += 4;
    v.setUint32(o, data.length, true); o += 4;
    v.setUint16(o, n.length, true); o += 2;
    v.setUint16(o, 0, true); o += 2; // extra
  };
  head(0x04034b50, false);
  out.set(n, o); o += n.length;
  out.set(data, o); o += data.length;
  const central = o;
  head(0x02014b50, true);
  v.setUint16(o, 0, true); o += 2; // comment
  v.setUint16(o, 0, true); o += 2; // disk
  v.setUint16(o, 0, true); o += 2; // internal attrs
  v.setUint32(o, 0, true); o += 4; // external attrs
  v.setUint32(o, 0, true); o += 4; // local header offset
  out.set(n, o); o += n.length;
  const centralSize = o - central;
  v.setUint32(o, 0x06054b50, true); o += 4;
  v.setUint16(o, 0, true); o += 2;
  v.setUint16(o, 0, true); o += 2;
  v.setUint16(o, 1, true); o += 2;
  v.setUint16(o, 1, true); o += 2;
  v.setUint32(o, centralSize, true); o += 4;
  v.setUint32(o, central, true); o += 4;
  v.setUint16(o, 0, true); o += 2;
  return out;
}
