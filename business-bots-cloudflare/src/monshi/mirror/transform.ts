/**
 * Telegram channel → Eitaa channel mirror: the pure parts (no I/O). A Telegram channel post is normalized into a
 * MirrorPayload (stored as the job's JSON), usernames are mapped to their Eitaa counterparts with entity offsets
 * kept right (UTF-16 code units — JS string indices are the same units), and the Eitaa TL objects are built.
 */
import { createHash } from 'node:crypto';
import type { MessageEntity } from 'grammy/types';
import { toEitaaEntities } from '../eitaa/menu';

/** Bot API getFile refuses anything bigger: such files are posted as caption only and the owner is told. */
export const TG_DOWNLOAD_LIMIT = 20 * 1024 * 1024;
/** From 10 MB the «big file» calls are used (the official web client: size >= 10485760). */
export const BIG_FILE_THRESHOLD = 10 * 1024 * 1024;
/** Part size as Eitaa's web client picks it: 32 KB under 100 KB, 512 KB over 64 MB, else 256 KB. */
export const partSize = (size: number): number => (size > 64 * 1024 * 1024 ? 512 * 1024 : size < 100 * 1024 ? 32 * 1024 : 256 * 1024);

export type MirrorType = 'text' | 'photo' | 'video' | 'animation' | 'document' | 'audio' | 'voice' | 'video_note' | 'unsupported';

export interface MirrorFile {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  mime_type?: string;
  file_name?: string;
  duration?: number;
  width?: number;
  height?: number;
  title?: string;
  performer?: string;
}

export interface MirrorPayload {
  type: MirrorType;
  text: string;
  entities: MessageEntity[];
  file?: MirrorFile;
  /** what an unsupported post is (sticker, poll, …) */
  what?: string;
  chat: { id: number; title?: string; username?: string };
  message_id: number;
  media_group_id?: string;
}

const UNSUPPORTED_KINDS = ['sticker', 'poll', 'location', 'venue', 'contact', 'dice', 'game', 'story', 'paid_media', 'invoice'];

/** A Telegram channel post (or edited one) → what the mirror needs from it. */
export function extractPost(m: any): MirrorPayload {
  const base = {
    text: (m.text ?? m.caption ?? '') as string,
    entities: ((m.text !== undefined ? m.entities : m.caption_entities) ?? []) as MessageEntity[],
    chat: { id: m.chat?.id, title: m.chat?.title, username: m.chat?.username },
    message_id: m.message_id,
    ...(m.media_group_id ? { media_group_id: String(m.media_group_id) } : {}),
  };
  const f = (o: any): MirrorFile => {
    const out: MirrorFile = { file_id: o.file_id, file_unique_id: o.file_unique_id };
    for (const k of ['file_size', 'mime_type', 'file_name', 'duration', 'width', 'height', 'title', 'performer'] as const) {
      if (o[k] !== undefined && o[k] !== null) (out as any)[k] = o[k];
    }
    return out;
  };
  if (m.photo?.length) return { ...base, type: 'photo', file: f(m.photo[m.photo.length - 1]) };
  // an animation message also carries `document`: check it first
  if (m.animation) return { ...base, type: 'animation', file: f(m.animation) };
  for (const t of ['video', 'video_note', 'voice', 'audio', 'document'] as const) {
    if (m[t]) {
      const file = f(m[t]);
      // a video note is square: its `length` is both sides
      if (t === 'video_note' && m[t].length) Object.assign(file, { width: m[t].length, height: m[t].length });
      return { ...base, type: t, file };
    }
  }
  if (m.text !== undefined) return { ...base, type: 'text' };
  const what = UNSUPPORTED_KINDS.find((k) => m[k] !== undefined) ?? 'other';
  return { ...base, type: 'unsupported', what };
}

/** Telegram's own size for a file; null when the update doesn't say (getFile then decides). */
export const tooBigToDownload = (p: MirrorPayload): boolean => !!p.file && (p.file.file_size ?? 0) > TG_DOWNLOAD_LIMIT;

// ─── username mapping ────────────────────────────────────────────────────────

/** Stored map: Telegram username (lowercase, no @) → Eitaa username (no @). */
export type UsernameMap = Record<string, string>;

export const cleanUsername = (s: string): string | null => {
  const u = s.trim().replace(/^@/, '').replace(/^(https?:\/\/)?(www\.)?(t|telegram|eitaa)\.(me|com)\//i, '');
  return /^[A-Za-z0-9_]{3,32}$/.test(u) ? u : null;
};

interface Rep { start: number; end: number; text: string }

// @username, or a t.me / telegram.me link to it (scheme optional)
const USERNAME_RE = /(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/([A-Za-z0-9_]{3,32})\b|@([A-Za-z0-9_]{3,32})\b/gi;

function findReplacements(text: string, map: UsernameMap): Rep[] {
  const reps: Rep[] = [];
  if (!Object.keys(map).length) return reps;
  for (const m of text.matchAll(USERNAME_RE)) {
    const start = m.index!;
    const link = m[1] !== undefined;
    const to = map[(m[1] ?? m[2]).toLowerCase()];
    if (!to) continue;
    // an e-mail (a@b) or a word glued in front is not a mention
    if (!link && start > 0 && /[A-Za-z0-9_.]/.test(text[start - 1])) continue;
    const scheme = /^https?:\/\//i.test(m[0]) ? 'https://' : '';
    reps.push({ start, end: start + m[0].length, text: link ? scheme + 'eitaa.com/' + to : '@' + to });
  }
  return reps;
}

export function mapUrl(url: string, map: UsernameMap): string {
  const m = /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/([A-Za-z0-9_]{3,32})(.*)$/i.exec(url);
  const to = m && map[m[1].toLowerCase()];
  // a post link (t.me/chan/123) can't be mapped: Eitaa's post ids differ
  return to && !/^\/\d/.test(m![2]) ? 'https://eitaa.com/' + to + m![2] : url;
}

/**
 * Replaces mapped usernames in the text and moves every entity with it. Positions are UTF-16 units (as in the Bot
 * API). An entity edge inside a replaced span snaps to that span's edge, so a mention entity over «@old» covers «@new».
 * text_mention (a Telegram user by id) means nothing on Eitaa: it becomes plain text.
 */
export function applyUsernameMap(text: string, entities: MessageEntity[], map: UsernameMap): { text: string; entities: MessageEntity[] } {
  const reps = findReplacements(text, map);
  let out = '';
  let pos = 0;
  const shifted: { start: number; end: number; newStart: number; newEnd: number }[] = [];
  for (const r of reps) {
    out += text.slice(pos, r.start);
    const newStart = out.length;
    out += r.text;
    shifted.push({ start: r.start, end: r.end, newStart, newEnd: out.length });
    pos = r.end;
  }
  out += text.slice(pos);
  const map1 = (p: number, edge: 'start' | 'end'): number => {
    let delta = 0;
    for (const s of shifted) {
      if (p >= s.end) { delta = s.newEnd - s.end; continue; }
      if (p > s.start) return edge === 'start' ? s.newStart : s.newEnd;
      break;
    }
    return p + delta;
  };
  const ents: MessageEntity[] = [];
  for (const e of entities) {
    if (e.type === 'text_mention' || e.type === 'custom_emoji') continue;
    const offset = map1(e.offset, 'start');
    const length = map1(e.offset + e.length, 'end') - offset;
    if (length <= 0) continue;
    const copy: any = { ...e, offset, length };
    if (e.type === 'text_link') copy.url = mapUrl((e as any).url, map);
    ents.push(copy);
  }
  return { text: out, entities: ents };
}

const EXTRA_TYPES: Record<string, string> = {
  email: 'messageEntityEmail', phone_number: 'messageEntityPhone', cashtag: 'messageEntityCashtag', bank_card: 'messageEntityBankCard',
};

/** Telegram entities → Eitaa TL entities; spoiler / custom emoji have no Eitaa form and are dropped. */
export function mirrorEntities(entities: MessageEntity[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const e of entities) {
    if (EXTRA_TYPES[e.type]) out.push({ _: EXTRA_TYPES[e.type], offset: e.offset, length: e.length });
    else out.push(...toEitaaEntities([(e.type as string) === 'expandable_blockquote' ? { ...e, type: 'blockquote' } as MessageEntity : e]));
  }
  return out;
}

// ─── Eitaa media ─────────────────────────────────────────────────────────────

export const partCount = (size: number): number => Math.max(1, Math.ceil(size / partSize(size)));
export const isBigFile = (size: number): boolean => size >= BIG_FILE_THRESHOLD;

const EXT: Record<string, string> = { photo: 'jpg', video: 'mp4', animation: 'mp4', video_note: 'mp4', voice: 'ogg', audio: 'mp3', document: 'bin' };

export function fileName(p: MirrorPayload): string {
  return p.file?.file_name || p.type + '_' + p.message_id + '.' + (EXT[p.type] ?? 'bin');
}

/**
 * Eitaa refuses any upload whose name says .html/.htm (MEDIA_EMPTY16: the filename attribute, the inputFile name, any
 * case, trailing dot/space). /mirror_debug html2 found the one way it takes and shows as HTML: inputFile.name
 * «file.txt», NO documentAttributeFilename, mime text/html (shown as «file», opens in the browser as HTML).
 */
export const isHtmlName = (name: string): boolean => /\.html?$/i.test(name.trim());
export const HTML_UPLOAD_NAME = 'file.txt';
/** Told to the owner with an .html sent to Eitaa: it may open as source text (Eitaa stores it as text/plain). */
export const HTML_OPEN_HINT = 'اگر به‌صورت کد باز شد: در ایتا «ذخیره در دانلودها» را بزنید، در فایل‌منیجر اسمش را به .html تغییر دهید و باز کنید.';
export const isHtmlDoc = (p: MirrorPayload): boolean => p.type === 'document' && isHtmlName(fileName(p));

/** The InputFile of a finished upload: big files (> 10 MB) have no md5 and use inputFileBig. */
export function inputFile(fileId: string, size: number, name: string, md5 = ''): Record<string, unknown> {
  const parts = partCount(size);
  return isBigFile(size)
    ? { _: 'inputFileBig', id: fileId, parts, name }
    : { _: 'inputFile', id: fileId, parts, name, md5_checksum: md5 };
}

/** Lowercase hex MD5 (node:crypto; Workers have it with nodejs_compat). */
export const md5Hex = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');

/** inputMediaUploaded* for an uploaded file of this post. */
export function uploadedMedia(p: MirrorPayload, file: Record<string, unknown>): Record<string, unknown> {
  if (p.type === 'photo') return { _: 'inputMediaUploadedPhoto', flags: 0, file };
  if (isHtmlDoc(p)) return { _: 'inputMediaUploadedDocument', flags: 16, file, mime_type: 'text/html', attributes: [] };
  const f = p.file ?? ({} as MirrorFile);
  const name = { _: 'documentAttributeFilename', file_name: fileName(p) };
  const video = (round: boolean) => ({
    _: 'documentAttributeVideo', flags: 2 | (round ? 1 : 0), duration: f.duration ?? 0, w: f.width ?? 0, h: f.height ?? 0,
  });
  let mime = f.mime_type;
  let attributes: Record<string, unknown>[];
  switch (p.type) {
    case 'video': attributes = [video(false), name]; mime ??= 'video/mp4'; break;
    case 'video_note': attributes = [video(true)]; mime ??= 'video/mp4'; break;
    case 'animation': attributes = [video(false), { _: 'documentAttributeAnimated' }, name]; mime ??= 'video/mp4'; break;
    case 'voice': attributes = [{ _: 'documentAttributeAudio', flags: 1 << 10, duration: f.duration ?? 0 }]; mime ??= 'audio/ogg'; break;
    case 'audio': {
      const flags = (f.title ? 1 : 0) | (f.performer ? 2 : 0);
      attributes = [{ _: 'documentAttributeAudio', flags, duration: f.duration ?? 0, title: f.title, performer: f.performer }, name];
      mime ??= 'audio/mpeg';
      break;
    }
    default: attributes = [name]; mime ??= 'application/octet-stream';
  }
  // flags.4 force_file: a document stays a file (Eitaa won't turn a .mp4 «document» into a video)
  return { _: 'inputMediaUploadedDocument', flags: p.type === 'document' ? 16 : 0, file, mime_type: mime, attributes };
}

/** messages.uploadMedia's answer → the inputMedia that sendMultiMedia takes (JSON-safe: bytes as number arrays). */
export function storedMedia(media: any): Record<string, unknown> | null {
  const ref = (o: any) => ({ id: String(o.id), access_hash: String(o.access_hash), file_reference: Array.from(o.file_reference ?? []) });
  if (media?._ === 'messageMediaPhoto' && media.photo?._ === 'photo') return { _: 'inputMediaPhoto', flags: 0, id: { _: 'inputPhoto', ...ref(media.photo) } };
  if (media?._ === 'messageMediaDocument' && media.document?._ === 'document') return { _: 'inputMediaDocument', flags: 0, id: { _: 'inputDocument', ...ref(media.document) } };
  return null;
}

/**
 * Eitaa message ids from a send's Updates, in the order of the given random ids (null where unknown).
 * updateMessageID links our random_id to the new id; a single send may also come back as updateShortSentMessage.
 */
export function sentIds(r: any, randomIds: string[]): (number | null)[] {
  if (r?._ === 'updateShortSentMessage' && typeof r.id === 'number') return randomIds.map((_x, i) => (i === 0 ? r.id : null));
  const updates: any[] = r?.updates ?? (r?.update ? [r.update] : []);
  const byRandom = new Map<string, number>();
  for (const u of updates) if (u._ === 'updateMessageID') byRandom.set(String(u.random_id), u.id);
  const ids = randomIds.map((rid) => byRandom.get(String(rid)) ?? null);
  if (ids.every((x) => x === null)) {
    // no updateMessageID: the channel messages themselves, in order
    const msgs = updates.filter((u) => u._ === 'updateNewChannelMessage' || u._ === 'updateNewMessage').map((u) => u.message?.id).filter((x) => typeof x === 'number');
    if (msgs.length === randomIds.length) return msgs;
  }
  return ids;
}

/**
 * Finds what we just posted among the channel's latest messages (messages.getHistory): messages dated ≥ `since`, with
 * media iff `media`; one message must carry exactly our text, an album is the group (grouped_id) of `count` items —
 * or `count` media messages in a row. Returns their ids ascending, or null when it isn't there (yet).
 */
export function matchHistory(history: any, o: { since: number; count: number; media: boolean; text: string }): number[] | null {
  const msgs: any[] = (history?.messages ?? []).filter((m: any) => m?._ === 'message' && typeof m.id === 'number' && (m.date ?? 0) >= o.since);
  const hasMedia = (m: any) => !!m.media && m.media._ !== 'messageMediaEmpty' && m.media._ !== 'messageMediaWebPage';
  const cand = msgs.filter((m) => hasMedia(m) === o.media).sort((a, b) => a.id - b.id);
  if (o.count <= 1) {
    const want = o.text.trim();
    const m = cand.find((x) => String(x.message ?? '').trim() === want);
    return m ? [m.id] : null;
  }
  const groups = new Map<string, any[]>();
  for (const m of cand) if (m.grouped_id) groups.set(String(m.grouped_id), [...(groups.get(String(m.grouped_id)) ?? []), m]);
  for (const g of groups.values()) if (g.length === o.count) return g.map((m) => m.id);
  return !groups.size && cand.length === o.count ? cand.map((m) => m.id) : null;
}

/** Link to a Telegram channel post (public → t.me/name/id, private → t.me/c/<id>/id). */
export function postLink(p: MirrorPayload): string {
  if (p.chat.username) return 'https://t.me/' + p.chat.username + '/' + p.message_id;
  return 'https://t.me/c/' + String(p.chat.id).replace(/^-100/, '') + '/' + p.message_id;
}

export const TYPE_FA: Record<MirrorType, string> = {
  text: 'متن', photo: 'عکس', video: 'ویدیو', animation: 'گیف', document: 'فایل', audio: 'آهنگ', voice: 'ویس', video_note: 'ویدیو مسیج', unsupported: 'نوع پشتیبانی‌نشده',
};
