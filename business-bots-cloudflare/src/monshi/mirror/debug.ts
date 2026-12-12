/**
 * /mirror_debug: finds out how Eitaa accepts an uploaded photo from this Worker. A tiny generated JPEG is sent to the
 * account's own Saved Messages (inputPeerSelf: nothing public) in several ways, stopping at the first that works; the
 * owner gets each way's raw answer. The test message is deleted again. Each way costs 2–3 calls (+1 delete).
 */
import type { MonshiApp } from '../../apps';
import { call, randomLong, UPLOAD_ENDPOINTS } from '../eitaa/client';
import type { EitaaSession } from '../eitaa/session';
import { sentIds, storedMedia } from './transform';
import { docMedia, docVariants, zipOne } from './docs';

const API_HOST = 'https://hasan.eitaa.ir/eitaa/';

// 16×16 orange JPEG (633 bytes)
const JPEG_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDoaKKK+RPXP//Z';
export const DEBUG_JPEG = Uint8Array.from(atob(JPEG_B64), (c) => c.charCodeAt(0));

/** The same JPEG padded with comment segments to about `size` bytes (still a valid image), like a real photo's size. */
export function paddedJpeg(size: number): Uint8Array {
  const out = new Uint8Array(Math.max(size, DEBUG_JPEG.length));
  out.set(DEBUG_JPEG.subarray(0, 2), 0); // SOI
  let o = 2;
  let left = out.length - DEBUG_JPEG.length;
  while (left > 4) {
    const len = Math.min(65535, left - 2); // a COM segment: FF FE, 2-byte length (counts itself), data
    out[o] = 0xff; out[o + 1] = 0xfe; out[o + 2] = len >> 8; out[o + 3] = len & 0xff;
    out.fill(0x20, o + 4, o + 2 + len);
    o += 2 + len;
    left -= 2 + len;
  }
  out.set(DEBUG_JPEG.subarray(2), o);
  return out.subarray(0, o + DEBUG_JPEG.length - 2);
}

export interface Variant {
  name: string;
  /** host for the file part */
  partHost: 'upload' | 'api';
  /** send peer + totalFileSize with the part */
  extra: boolean;
  /** host for uploadMedia / sendMedia */
  sendHost: 'upload' | 'api';
  media: 'photo' | 'document' | 'uploadMedia';
  /** file size (default: the 633-byte JPEG) and part size (default: one part) */
  bytes?: number;
  part?: number;
  /** uploads to try (a fresh file id each time) before giving up — measures luck */
  tries?: number;
}

/** Most likely first (the fix in production), the old ways last for comparison. */
export const VARIANTS: Variant[] = [
  { name: 'A: part→upload host (peer+size), sendMedia→same upload host, photo', partHost: 'upload', extra: true, sendHost: 'upload', media: 'photo' },
  { name: 'B: like A without peer/size (flags 0)', partHost: 'upload', extra: false, sendHost: 'upload', media: 'photo' },
  { name: 'C: like A, as document image/jpeg', partHost: 'upload', extra: true, sendHost: 'upload', media: 'document' },
  { name: 'D: like A, uploadMedia on the upload host → sendMedia(inputMediaPhoto) on hasan', partHost: 'upload', extra: true, sendHost: 'upload', media: 'uploadMedia' },
  { name: 'E: part→hasan, sendMedia→hasan', partHost: 'api', extra: true, sendHost: 'api', media: 'photo' },
  { name: 'F: part→upload host, sendMedia→hasan (the failing production way)', partHost: 'upload', extra: true, sendHost: 'api', media: 'photo' },
];

/**
 * Round 2: path A works for a 633-byte photo but production (116–221 KB in one 256 KB part, to a channel) does not.
 * Every way runs (no early stop) so the sizes can be compared.
 */
export const SIZE_VARIANTS: Variant[] = [
  { name: 'A1: 633 B, 1 part (control = round-1 A)', partHost: 'upload', extra: true, sendHost: 'upload', media: 'photo' },
  { name: 'A2: 220 KB, 1 part of 256 KB (like production)', partHost: 'upload', extra: true, sendHost: 'upload', media: 'photo', bytes: 220_000 },
  { name: 'A3: 220 KB, 32 KB parts (7)', partHost: 'upload', extra: true, sendHost: 'upload', media: 'photo', bytes: 220_000, part: 32 * 1024 },
  { name: 'A4: 220 KB, 1 part, no peer/size (flags 0)', partHost: 'upload', extra: false, sendHost: 'upload', media: 'photo', bytes: 220_000 },
  { name: 'A5: 220 KB, 1 part, up to 3 fresh uploads', partHost: 'upload', extra: true, sendHost: 'upload', media: 'photo', bytes: 220_000, tries: 3 },
];

export interface VariantResult { name: string; ok: boolean; detail: string }

const short = (x: unknown): string => (x instanceof Error ? x.message : typeof x === 'object' ? String((x as any)?._ ?? JSON.stringify(x)) : String(x)).slice(0, 180);

async function tryVariant(app: MonshiApp, s: EitaaSession, v: Variant, host: string): Promise<VariantResult & { msgId?: number }> {
  const notes: string[] = [];
  for (let k = 1; k <= (v.tries ?? 1); k++) {
    const r = await tryOnce(app, s, v, k === 1 ? host : UPLOAD_ENDPOINTS[(UPLOAD_ENDPOINTS.indexOf(host) + k - 1) % UPLOAD_ENDPOINTS.length]);
    if (r.ok || k === (v.tries ?? 1) || app.apps.budget.remaining() < 8) return { ...r, detail: [...notes, r.detail].join(' | ') };
    notes.push('try ' + k + ': ' + r.detail);
  }
  return { name: v.name, ok: false, detail: notes.join(' | ') };
}

async function tryOnce(app: MonshiApp, s: EitaaSession, v: Variant, host: string): Promise<VariantResult & { msgId?: number }> {
  const fileId = randomLong();
  const partHost = v.partHost === 'upload' ? host : API_HOST;
  const sendHost = v.sendHost === 'upload' ? host : API_HOST;
  const data = v.bytes ? paddedJpeg(v.bytes) : DEBUG_JPEG;
  const size = v.part ?? Math.max(data.length, 1);
  const parts = Math.ceil(data.length / size);
  const extra = v.extra ? { flags: 3, peer: { _: 'peerUser', user_id: s.me.id }, totalFileSize: data.length } : { flags: 0 };
  let step = 'saveFilePart';
  const tag = host.replace(/^https:\/\//, '').replace(/\/.*$/, '') + ' ';
  try {
    for (let i = 0; i < parts; i++) {
      const part = await call(app, s, 'upload.saveFilePart', { file_id: fileId, file_part: i, bytes: data.subarray(i * size, (i + 1) * size), ...extra }, partHost);
      if (!(part === true || part?._ === 'boolTrue')) return { name: v.name, ok: false, detail: tag + 'saveFilePart ' + i + ' → ' + short(part) };
    }
    const file = { _: 'inputFile', id: fileId, parts, name: 'mirror_debug.jpg', md5_checksum: '' };
    let media: Record<string, unknown> = v.media === 'document'
      ? { _: 'inputMediaUploadedDocument', flags: 0, file, mime_type: 'image/jpeg', attributes: [{ _: 'documentAttributeFilename', file_name: 'mirror_debug.jpg' }] }
      : { _: 'inputMediaUploadedPhoto', flags: 0, file };
    let finalHost = sendHost;
    if (v.media === 'uploadMedia') {
      step = 'uploadMedia';
      const m = await call(app, s, 'messages.uploadMedia', { peer: { _: 'inputPeerSelf' }, media }, sendHost);
      const stored = storedMedia(m);
      if (!stored) return { name: v.name, ok: false, detail: 'uploadMedia → ' + short(m) };
      media = stored;
      finalHost = API_HOST;
    }
    step = 'sendMedia';
    const rid = randomLong();
    const r = await call(app, s, 'messages.sendMedia', { flags: 0, peer: { _: 'inputPeerSelf' }, media, message: '🧪 mirror_debug', random_id: rid }, finalHost);
    const id = sentIds(r, [rid])[0] ?? undefined;
    return { name: v.name, ok: true, detail: tag + 'sendMedia → ' + short(r) + (id ? ' (id ' + id + ')' : ''), msgId: id };
  } catch (err) {
    return { name: v.name, ok: false, detail: tag + step + ' ✗ ' + short(err) };
  }
}

/**
 * mode 'hosts' (round 1): the host/flag variants in order until one works. mode 'sizes' (default, round 2): every size
 * variant. Test messages that went out are deleted.
 */
export const DEBUG_HTML = new TextEncoder().encode('<!doctype html><html><head><meta charset="utf-8"><title>test</title></head><body><p>سلام mirror_debug</p></body></html>\n');

/**
 * html mode: a tiny HTML file to Saved Messages as a document, every way of docVariants (MIME, name, force_file,
 * .htm, zipped), each a fresh upload on one upload host; every answer is reported, the test messages deleted.
 */
async function runHtmlDebug(app: MonshiApp, s: EitaaSession, host: string): Promise<{ results: VariantResult[]; sent: number[] }> {
  const results: VariantResult[] = [];
  const sent: number[] = [];
  const tag = host.replace(/^https:\/\//, '').replace(/\/.*$/, '') + ' ';
  for (const v of docVariants('test.html', 'text/html')) {
    const name = 'H: ' + v.label + ' · ' + v.name + (v.force ? '' : ' · no force_file');
    if (app.apps.budget.remaining() < 5) {
      results.push({ name, ok: false, detail: 'skipped (out of this request\'s call budget)' });
      continue;
    }
    const data = v.zip ? zipOne('test.html', DEBUG_HTML) : DEBUG_HTML;
    const fileId = randomLong();
    let step = 'saveFilePart';
    try {
      const part = await call(app, s, 'upload.saveFilePart', { file_id: fileId, file_part: 0, bytes: data, flags: 3, peer: { _: 'peerUser', user_id: s.me.id }, totalFileSize: data.length }, host);
      if (!(part === true || part?._ === 'boolTrue')) {
        results.push({ name, ok: false, detail: tag + 'saveFilePart → ' + short(part) });
        continue;
      }
      step = 'sendMedia';
      const rid = randomLong();
      const file = { _: 'inputFile', id: fileId, parts: 1, name: v.name, md5_checksum: '' };
      const r = await call(app, s, 'messages.sendMedia', { flags: 0, peer: { _: 'inputPeerSelf' }, media: docMedia(v, file), message: '', random_id: rid }, host);
      const id = sentIds(r, [rid])[0] ?? undefined;
      if (id) sent.push(id);
      results.push({ name, ok: true, detail: tag + 'sendMedia → ' + short(r) + (id ? ' (id ' + id + ')' : '') });
    } catch (err) {
      results.push({ name, ok: false, detail: tag + step + ' ✗ ' + short(err) });
    }
  }
  return { results, sent };
}

export async function runMirrorDebug(app: MonshiApp, s: EitaaSession, mode: 'hosts' | 'sizes' | 'html' = 'sizes'): Promise<{ host: string; results: VariantResult[]; deleted?: boolean }> {
  // one upload host for the whole run, so «same host» really is the same host
  const host = UPLOAD_ENDPOINTS[Math.floor(Math.random() * UPLOAD_ENDPOINTS.length)];
  const results: VariantResult[] = [];
  let deleted: boolean | undefined;
  const sent: number[] = [];
  if (mode === 'html') {
    const h = await runHtmlDebug(app, s, host);
    if (h.sent.length) deleted = await call(app, s, 'messages.deleteMessages', { flags: 1, id: h.sent }).then(() => true, () => false);
    return { host, results: h.results, deleted };
  }
  for (const v of mode === 'hosts' ? VARIANTS : SIZE_VARIANTS) {
    const need = (v.part && v.bytes ? Math.ceil(v.bytes / v.part) : 1) + 3;
    if (app.apps.budget.remaining() < need + 2) {
      results.push({ name: v.name, ok: false, detail: 'skipped (out of this request\'s call budget)' });
      continue;
    }
    const r = await tryVariant(app, s, v, host);
    results.push({ name: r.name, ok: r.ok, detail: r.detail });
    if (r.msgId) sent.push(r.msgId);
    if (r.ok && mode === 'hosts') break;
  }
  if (sent.length) deleted = await call(app, s, 'messages.deleteMessages', { flags: 1, id: sent }).then(() => true, () => false);
  return { host, results, deleted };
}
