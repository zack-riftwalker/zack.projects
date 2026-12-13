/**
 * Telegram channel → Eitaa channel mirror: the worker. Runs after each fast-poller tick (Durable Object alarm, every
 * few seconds) and in the minute cron when that one is down. Every step is resumable and bounded: a big file is
 * uploaded a slice of 512 KB parts per invocation (the progress is stored), so one invocation never exceeds its
 * 50-subrequest budget nor holds the Eitaa poller for long.
 *
 * No double posts: a row is claimed (lease) before any work, and its random_id is stored before the send — a retry
 * after a lost answer sends the same random_id, which Eitaa (like Telegram) refuses as RANDOM_ID_DUPLICATE.
 */
import type { MonshiApp } from '../../apps';
import { BudgetExceededError } from '../../lib/budget';
import { Markup } from '../../lib/markup';
import { call, EitaaError, randomLong, uploadEndpoint } from '../eitaa/client';
import { loadSession, type EitaaSession } from '../eitaa/session';
import { eitaaPeer, K_FLOOD, loadMirrorConfig, type MirrorConfig } from './config';
import { docMedia, docVariants, extOf, zipOne } from './docs';
import { MirrorDb, type MirrorRow } from './db';
import {
  applyUsernameMap, fileName, matchHistory, inputFile, isBigFile, md5Hex, mirrorEntities, partCount, partSize, postLink, sentIds,
  storedMedia, tooBigToDownload, TYPE_FA, uploadedMedia, isHtmlDoc, HTML_OPEN_HINT, HTML_UPLOAD_NAME, type MirrorPayload,
} from './transform';

/** Album items arrive as separate updates: wait this long after the newest one before sending the album. */
export const ALBUM_WAIT_MS = 8_000;
export const LEASE_MS = 120_000;
export const MAX_ATTEMPTS = 6;
/** Wall time one invocation may spend uploading (the fast poller's next customer poll waits for it). */
export const SLICE_MS = 20_000;
/** Kept for finishing a send: stage in Saved Messages + save + forward (+ its fallback) + save «sent» + delete the copy + the owner's notice. */
export const FINISH_UNITS = 7;

const backoff = (attempt: number): number => Math.min(15_000 * 2 ** (attempt - 1), 10 * 60_000);

interface Upload { file_id: string; done: number; path?: string; size?: number; part_size?: number }
interface Progress {
  upload?: Upload;
  /** finished upload (single post) */
  file?: Record<string, unknown>;
  /** finished upload of an album item (uploadMedia → inputMediaPhoto/Document) */
  media?: Record<string, unknown>;
  /** album item that can't be in the album (too big / unsupported) */
  excluded?: 'too_big' | 'unsupported';
  random_id?: string;
  /** caption only: the file was too big for the bot */
  manual?: boolean;
  /** the staged copy in the account's Saved Messages, forwarded to the channel from there */
  self_ids?: number[];
  album?: { items: number[]; random_ids: string[]; members: number[]; self_ids?: number[] };
  member_of?: number;
  /** the Eitaa channel id it was sent to (edits and deletes must go to that one) */
  eitaa?: string;
  /** unix seconds (−30 s) just before the first forward/send: our message in the channel is dated at or after it */
  fwd_at?: number;
  /** a send/forward was not confirmed in the channel: the next try looks there first and then sends with a new random_id */
  unconf?: boolean;
}

interface Run {
  app: MonshiApp;
  s: EitaaSession;
  cfg: MirrorConfig;
  db: MirrorDb;
  reserve: number;
  deadline: number;
  started: number;
  /** Telegram files downloaded in this invocation (a same-tick re-upload doesn't download again) */
  files?: Map<string, Uint8Array>;
}

class MirrorFlood extends Error {
  constructor(readonly until: number) {
    super('FLOOD_WAIT');
  }
}

const nowMs = (run: Run): number => run.app.apps.now().getTime();
const left = (run: Run): number => run.app.apps.budget.remaining() - run.reserve;
const timeUp = (run: Run): boolean => Date.now() > run.deadline;
const parseProgress = (raw: string | null): Progress => (raw ? JSON.parse(raw) : {});
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 200);

export interface MirrorOpts {
  /** subrequests to leave for jobs after this one in the same invocation */
  reserve?: number;
  /** wall time (ms) this run may take */
  sliceMs?: number;
}

/** One bounded pass over the due mirror work. Never throws for a single bad post. */
export async function processMirror(app: MonshiApp, opts: MirrorOpts = {}): Promise<void> {
  const cfg = await loadMirrorConfig(app);
  // files the owner sends to Saved Messages (/eitaa on a document) need no channel setup; flag = something is queued
  const savedOnly = !cfg.active;
  if (savedOnly && (await app.ctx.getState(K_SAVED_PENDING)) !== '1') return;
  const now = app.apps.now().getTime();
  if (Number((await app.ctx.getState(K_FLOOD)) ?? 0) > now) return;
  const reserve = opts.reserve ?? 0;
  if (app.apps.budget.remaining() - reserve < FINISH_UNITS + 3) return;
  const s = await loadSession(app);
  if (!s) return;
  const run: Run = { app, s, cfg, db: new MirrorDb(app.raw), reserve, deadline: Date.now() + (opts.sliceMs ?? SLICE_MS), started: Date.now() };
  const rows = (await run.db.due(now)).filter((r) => !savedOnly || r.kind === 'saved');
  if (savedOnly && !rows.length) await app.ctx.setState(K_SAVED_PENDING, '0');
  const groups = new Set<string>();
  for (const row of rows) {
    if (left(run) < FINISH_UNITS + 3 || timeUp(run)) break;
    try {
      if (row.kind === 'saved') await processSaved(run, row);
      else if (row.kind === 'edit') await processEdit(run, row);
      else if (row.media_group_id) {
        if (groups.has(row.media_group_id)) continue;
        groups.add(row.media_group_id);
        await processAlbum(run, row);
      } else await processPost(run, row);
    } catch (err) {
      if (err instanceof MirrorFlood) {
        await app.ctx.setState(K_FLOOD, String(err.until));
        console.warn('⏳ [Mirror] FLOOD_WAIT: paused until ' + new Date(err.until).toISOString());
        return;
      }
      if (err instanceof BudgetExceededError) return; // the lease runs out and the next tick resumes
      console.error('❌ [Mirror] row ' + row.id + ' failed:', errText(err));
    }
  }
}

// ─── Telegram download + Eitaa upload ────────────────────────────────────────

async function download(run: Run, path: string): Promise<Uint8Array> {
  const cached = run.files?.get(path);
  if (cached) return cached;
  const bytes = await fetchTelegramFile(run, path);
  (run.files ??= new Map()).set(path, bytes);
  return bytes;
}

const hostOf = (url: string): string => url.replace(/^https:\/\//, '').replace(/\/.*$/, '');

async function fetchTelegramFile(run: Run, path: string): Promise<Uint8Array> {
  run.app.apps.budget.take();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 60_000);
  try {
    const res = await run.app.apps.fetch('https://api.telegram.org/file/bot' + run.app.cfg.token + '/' + path, { signal: abort.signal });
    // never put the URL in an error: it holds the bot token
    if (!res.ok) throw new Error('Telegram file download: HTTP ' + res.status);
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Uploads (the rest of) a post's file to Eitaa. 'paused' = out of budget or time for now (progress is in `prog`);
 * 'too_big' = Telegram won't hand it to the bot. Otherwise the InputFile of the finished upload.
 */
interface UploadOpts {
  /** file name in the InputFile (default: the post's) */
  name?: string;
  /** turns the downloaded bytes into what is uploaded (e.g. zipped); must give the same result every time */
  prep?: (bytes: Uint8Array) => Uint8Array;
  /**
   * real md5_checksum in the InputFile (files < 10 MB). Documents need it: with "" Eitaa answers MEDIA_EMPTY
   * (/mirror_debug html, Dec 2026), while EitaaSharp, whose documents go through, sends the MD5. Photos work with "".
   */
  md5?: boolean;
}

async function uploadFile(run: Run, p: MirrorPayload, prog: Progress, opts: UploadOpts = {}): Promise<Record<string, unknown> | 'paused' | 'too_big'> {
  const u: Upload = (prog.upload ??= { file_id: randomLong(), done: 0 });
  if (!u.path) {
    let f;
    try {
      f = await run.app.api.getFile(p.file!.file_id);
    } catch (err: any) {
      if (/too big/i.test(err?.description ?? err?.message ?? '')) return 'too_big';
      throw err;
    }
    if (!f.file_path) throw new Error('getFile: no file_path');
    u.path = f.file_path;
    u.size = f.file_size;
  }
  if (left(run) < 2 + FINISH_UNITS) return 'paused';
  let bytes: Uint8Array;
  try {
    bytes = await download(run, u.path);
    if (opts.prep) bytes = opts.prep(bytes);
  } catch (err) {
    delete u.path; // the link may have expired (Telegram keeps it ≥ 1 h): ask for a new one next time
    throw err;
  }
  // parts of another size (an older version) can't be continued: start over under a new file id
  const size = partSize(bytes.length);
  if (u.part_size !== size || u.size !== bytes.length) Object.assign(u, { file_id: u.done ? randomLong() : u.file_id, done: 0, part_size: size });
  u.size = bytes.length;
  const total = partCount(bytes.length);
  const big = isBigFile(bytes.length);
  const host = uploadEndpoint(u.file_id);
  const sliceStart = u.done;
  while (u.done < total) {
    // at least one part per invocation, so a slow link still moves forward
    if (left(run) < 1 + FINISH_UNITS || (u.done > sliceStart && timeUp(run))) return 'paused';
    const chunk = bytes.subarray(u.done * size, (u.done + 1) * size);
    // Eitaa's layer adds optional peer (flags.0, type Peer) and totalFileSize (flags.1); the file is first sent to our
    // own Saved Messages (the way Eitaa accepts it — /mirror_debug), so the peer is our own user
    const extra = { flags: 1 | 2, peer: { _: 'peerUser', user_id: run.s.me.id }, totalFileSize: bytes.length };
    const r = big
      ? await call(run.app, run.s, 'upload.saveBigFilePart', { file_id: u.file_id, file_part: u.done, file_total_parts: total, bytes: chunk, ...extra }, host)
      : await call(run.app, run.s, 'upload.saveFilePart', { file_id: u.file_id, file_part: u.done, bytes: chunk, ...extra }, host);
    console.log('📤 [Mirror] part ' + (u.done + 1) + '/' + total + ' (' + chunk.length + ' B) → ' + hostOf(host) + ' file ' + u.file_id + ': ' + (r?._ ?? r));
    if (!(r === true || r?._ === 'boolTrue')) throw new EitaaError('upload part ' + u.done + ' refused: ' + (r?._ ?? r));
    u.done += 1;
  }
  return inputFile(u.file_id, bytes.length, opts.name ?? (isHtmlDoc(p) ? HTML_UPLOAD_NAME : fileName(p)), opts.md5 && !big ? md5Hex(bytes) : '');
}

// ─── sending ────────────────────────────────────────────────────────────────

/** A send; RANDOM_ID_DUPLICATE (an earlier try did get through) → null: published, id unknown. */
async function send(run: Run, method: string, params: Record<string, unknown>, endpoint?: string): Promise<any | null> {
  try {
    return await call(run.app, run.s, method, params, endpoint);
  } catch (err) {
    if (/RANDOM_ID_DUPLICATE/.test(errText(err))) return null;
    throw err;
  }
}

function textParams(run: Run, p: MirrorPayload) {
  const { text, entities } = applyUsernameMap(p.text, p.entities, run.cfg.map);
  const ents = mirrorEntities(entities);
  return { message: text, ...(ents.length ? { entities: ents } : {}), entFlag: ents.length ? 8 : 0 };
}

const snippet = (p: MirrorPayload): string => {
  const t = p.text.replace(/\s+/g, ' ').trim();
  return (p.type === 'text' ? '' : TYPE_FA[p.type] + (t ? ' · ' : '')) + (t.length > 70 ? t.slice(0, 70) + '…' : t);
};

async function tellOwner(run: Run, text: string, opts: { silent?: boolean; deleteId?: number } = {}): Promise<void> {
  try {
    await run.app.api.sendMessage(run.app.cfg.adminId, text, {
      disable_notification: opts.silent ?? false,
      link_preview_options: { is_disabled: true },
      ...(opts.deleteId ? Markup.inlineKeyboard([[Markup.button.callback('🗑 حذف از ایتا', 'mirdel:' + opts.deleteId)]]) : {}),
    });
  } catch (err) {
    console.warn('⚠️ [Mirror] owner notice failed:', errText(err));
  }
}

const manualNotice = (p: MirrorPayload, why: 'too_big' | 'unsupported', captionSent: boolean): string =>
  (why === 'too_big'
    ? '⚠️ فایل این پست بیشتر از ۲۰ مگابایت است و ربات تلگرام اجازه‌ی دانلودش را ندارد.'
    : '⚠️ این نوع پست (' + (p.what ?? 'نامشخص') + ') در ایتا پشتیبانی نمی‌شود.') +
  (captionSent ? '\nمتن/کپشن آن در ایتا منتشر شد؛ ' : '\n') + 'لطفاً ' + (why === 'too_big' ? 'فایل' : 'آن') + ' را دستی در کانال ایتا بگذارید:\n' + postLink(p);

async function published(run: Run, id: number, p: MirrorPayload, ids: (number | null)[], album = 0): Promise<void> {
  const known = ids.some((x) => typeof x === 'number');
  const what = album ? 'آلبوم ' + album + 'تایی' + (p.text.trim() ? ' · ' + snippet({ ...p, type: 'text' }) : '') : snippet(p);
  await tellOwner(run, '✅ پست در ایتا منتشر شد' + (what ? '\n' + what : '') + (known ? '' : '\n(شناسه‌ی پیام ایتا معلوم نشد؛ حذف از اینجا ممکن نیست)'), {
    silent: true, deleteId: known ? id : undefined,
  });
}

// ─── confirming that a post is really in the channel ────────────────────────

/** Logged with every post worked on: tells which build is really running (a Durable Object can keep an old bundle). */
export const MIRROR_BUILD = 'verify-2';
export const UNCONFIRMED_MAX = 5;
/** wait before the n-th retry of a post that could not be confirmed in the channel: 1, 2, 5, 5, 5 min */
export const UNCONFIRMED_BACKOFF = [60_000, 120_000, 300_000, 300_000, 300_000];
const HISTORY_LIMIT = 20;
const nowSec = (run: Run): number => Math.floor(nowMs(run) / 1000) - 30;

/**
 * Looks for our message among the channel's latest ones (1 call). Eitaa sometimes answers a forward/send without the
 * new message's id (RANDOM_ID_DUPLICATE, or updates without updateMessageID): that is no proof it was posted.
 */
async function findPosted(run: Run, o: { since: number; count: number; media: boolean; text: string }): Promise<number[] | null> {
  if (left(run) < 2) {
    console.warn('🔎 [Mirror] verify skipped: call budget (' + left(run) + ' left)');
    return null;
  }
  try {
    const h = await call(run.app, run.s, 'messages.getHistory', {
      peer: eitaaPeer(run.cfg.eitaa!), offset_id: 0, offset_date: 0, add_offset: 0, limit: HISTORY_LIMIT, max_id: 0, min_id: 0, hash: '0',
    });
    const found = matchHistory(h, o);
    const msgs: any[] = h?.messages ?? [];
    console.log('🔎 [Mirror] verify ' + (found ? 'FOUND ' + found.join(',') : 'NOT FOUND') + ' (' + h?._ + ', ' + msgs.length + ' messages, newest ' +
      msgs.map((m) => m?.id).filter((x) => typeof x === 'number').sort((a, b) => b - a)[0] + ', since ' + o.since + ', ' + o.count + (o.media ? ' media' : ' text') + ')');
    return found;
  } catch (err) {
    console.warn('⚠️ [Mirror] channel history read failed: ' + errText(err));
    return null;
  }
}

/** What Eitaa answered when it gave no message id (so we can see what it returns). */
const replyShape = (r: any): string =>
  r === null ? 'RANDOM_ID_DUPLICATE' : (r?._ ?? typeof r) + ' [' + (r?.updates ?? (r?.update ? [r.update] : [])).map((u: any) => u?._).join(',') + ']';

/**
 * Not confirmed in the channel: the staged Saved Messages copy stays, nothing is marked sent, the next try comes after
 * a backoff (and looks in the channel again before sending). After UNCONFIRMED_MAX tries: failed + the owner is told.
 * true = final.
 */
async function unconfirmed(run: Run, row: MirrorRow, prog: Progress, p: MirrorPayload): Promise<boolean> {
  const attempts = row.attempts + 1;
  const now = nowMs(run);
  prog.unconf = true;
  if (attempts >= UNCONFIRMED_MAX) {
    console.error('❌ [Mirror] ' + row.tg_message_id + ' not found in the channel after ' + attempts + ' tries, giving up');
    await run.db.save(row.id, { status: 'failed', attempts, error: 'not confirmed in the channel', progress: JSON.stringify(prog), lease_until: 0 }, now);
    await tellOwner(run, '❌ این پست در کانال ایتا دیده نشد (' + attempts + ' بار تلاش و بررسی شد).\n' + snippet(p) + '\n' +
      'برای تلاش دوباره: /mirror_post ' + row.tg_message_id + '\n' + postLink(p));
    return true;
  }
  console.warn('🔁 [Mirror] ' + row.tg_message_id + ' not found in the channel — retry ' + attempts + ' of ' + (UNCONFIRMED_MAX - 1));
  await run.db.save(row.id, { attempts, error: 'not confirmed in the channel', progress: JSON.stringify(prog), next_at: now + UNCONFIRMED_BACKOFF[attempts - 1], lease_until: 0 }, now);
  return false;
}

// ─── a single post ──────────────────────────────────────────────────────────

async function processPost(run: Run, row: MirrorRow, claimed = false): Promise<void> {
  const { db } = run;
  if (!claimed && !(await db.claim(row.id, nowMs(run), LEASE_MS))) return;
  const p: MirrorPayload = JSON.parse(row.payload);
  const prog = parseProgress(row.progress);
  try {
    let manual: 'too_big' | 'unsupported' | null = p.type === 'unsupported' ? 'unsupported' : tooBigToDownload(p) ? 'too_big' : null;
    const caption = p.text.trim();
    const t = textParams(run, p);
    const asMedia = !manual && !!p.file;
    let ids: (number | null)[] | null = null;
    let lastReply = '';
    console.log('🪞 [Mirror] post ' + row.tg_message_id + ' (build ' + MIRROR_BUILD + ', unconf=' + !!prog.unconf + ', fwd_at=' + prog.fwd_at + ')');
    // an earlier try may have reached the channel without us learning its id: look there before sending again
    if (prog.unconf && prog.fwd_at !== undefined) {
      const found = await findPosted(run, { since: prog.fwd_at, count: 1, media: asMedia, text: t.message });
      if (found) {
        console.log('✅ [Mirror] ' + row.tg_message_id + ' verified in the channel (' + found.join(',') + ')');
        ids = found;
        if (prog.self_ids) await deleteSelf(run, prog.self_ids);
      } else {
        // not there: a new send with a NEW random_id (the old one may already be burnt → RANDOM_ID_DUPLICATE) and a fresh fwd_at
        prog.random_id = randomLong();
        prog.unconf = false;
        delete prog.fwd_at;
      }
    }
    if (!ids) {
      // staged already (a lost forward answer): no new upload, the same copy is forwarded again
      if (p.file && !manual && !prog.file && !prog.self_ids) {
        const r = await uploadFile(run, p, prog, { md5: p.type !== 'photo' });
        if (r === 'paused') return void (await db.save(row.id, { progress: JSON.stringify(prog), lease_until: 0 }, nowMs(run)));
        if (r === 'too_big') manual = 'too_big';
        else prog.file = r;
      }
      if (manual) prog.manual = true;
      if (manual && !caption) {
        await db.save(row.id, { status: 'skipped', progress: JSON.stringify(prog), lease_until: 0, error: manual }, nowMs(run));
        await tellOwner(run, manualNotice(p, manual, false));
        return;
      }
      prog.random_id ??= randomLong();
      prog.eitaa = run.cfg.eitaa!.id;
      if (manual || !p.file) prog.fwd_at ??= nowSec(run);
      await db.save(row.id, { status: 'sending', progress: JSON.stringify(prog) }, nowMs(run));
      const base = { flags: t.entFlag, peer: eitaaPeer(run.cfg.eitaa!), message: t.message, random_id: prog.random_id, ...(t.entities ? { entities: t.entities } : {}) };
      if (manual || !p.file) {
        const r = await send(run, 'messages.sendMessage', base);
        ids = r === null ? [null] : sentIds(r, [prog.random_id]);
      } else {
        // media: staged in Saved Messages (the upload's proven path), then forwarded to the channel without the author
        if (!prog.self_ids) {
          const selfRid = randomLong();
          const r = await sendUploaded(run, row, p, prog, { ...base, peer: SELF, random_id: selfRid });
          const selfId = r ? sentIds(r, [selfRid])[0] : null;
          if (!selfId) throw new EitaaError('staging: Saved Messages id unknown (' + (r?._ ?? 'duplicate') + ')');
          prog.self_ids = [selfId];
          prog.fwd_at ??= nowSec(run);
          delete prog.file;
          delete prog.upload;
          await db.save(row.id, { progress: JSON.stringify(prog) }, nowMs(run)); // before the forward: a retry forwards the same copy
        } else if (prog.fwd_at === undefined) {
          prog.fwd_at = nowSec(run);
          await db.save(row.id, { progress: JSON.stringify(prog) }, nowMs(run));
        }
        const selfId = prog.self_ids[0];
        const d = await deliverStaged(run, {
          label: 'post ' + row.tg_message_id, selfIds: prog.self_ids, rids: [prog.random_id],
          media: async (rids) => send(run, 'messages.sendMedia', { ...base, random_id: rids[0], media: await stagedMedia(run, selfId) }),
          verify: () => findPosted(run, { since: prog.fwd_at!, count: 1, media: true, text: t.message }),
          onFallback: async () => {
            prog.unconf = true;
            await db.save(row.id, { progress: JSON.stringify(prog) }, nowMs(run));
          },
        });
        if (!d) {
          await unconfirmed(run, row, prog, p);
          return;
        }
        prog.random_id = d.rids[0];
        ids = d.ids;
      }
      if (typeof ids[0] !== 'number') {
        // no id in the answer: only the channel itself can tell whether it is there
        console.warn('⚠️ [Mirror] ' + row.tg_message_id + ': answer without a message id: ' + lastReply);
        const found = await findPosted(run, { since: prog.fwd_at!, count: 1, media: asMedia && !manual, text: t.message });
        if (!found) {
          await unconfirmed(run, row, prog, p);
          return;
        }
        console.log('✅ [Mirror] ' + row.tg_message_id + ' verified in the channel (' + found.join(',') + ')');
        ids = found;
      }
      if (prog.self_ids) await deleteSelf(run, prog.self_ids); // only now that the channel copy is confirmed
    }
    // never «sent» without a channel message id (a post whose id is unknown is not proven to exist)
    if (!ids.some((x) => typeof x === 'number')) {
      await unconfirmed(run, row, prog, p);
      return;
    }
    prog.unconf = false;
    delete prog.upload;
    await db.save(row.id, { status: 'sent', eitaa_msg_ids: JSON.stringify(ids), progress: JSON.stringify(prog), lease_until: 0, error: null }, nowMs(run));
    if (manual) await tellOwner(run, manualNotice(p, manual, true), { deleteId: ids[0] ? row.id : undefined });
    else await published(run, row.id, p, ids);
  } catch (err) {
    await failed(run, row, prog, p, err);
  }
}

/** Errors that mean the gateway lost the uploaded parts (they live on one instance behind the upload host). */
const PARTS_LOST = /part key|MEDIA_EMPTY|FILE_PART|FILE_PARTS_INVALID|FILE_ID_INVALID/;
export const TICK_UPLOADS = 3;

/**
 * sendMedia on the upload host holding the parts. If the gateway lost them («part key» / MEDIA_EMPTY), upload again
 * right away under a new file id (so likely another host/instance) and send again — up to TICK_UPLOADS uploads in
 * this invocation. Same random_id every time: a send that did get through is not posted twice.
 */
async function sendUploaded(run: Run, row: MirrorRow, p: MirrorPayload, prog: Progress, base: Record<string, unknown>): Promise<any | null> {
  for (let k = 1; ; k++) {
    const host = uploadEndpoint(String(prog.file!.id));
    console.log('📨 [Mirror] sendMedia ' + row.tg_message_id + ' → ' + hostOf(host) + ' file ' + prog.file!.id + ' (upload ' + k + ')');
    try {
      return await send(run, 'messages.sendMedia', { ...base, media: uploadedMedia(p, prog.file!) }, host);
    } catch (err) {
      const reason = errText(err);
      const path = prog.upload?.path;
      const need = partCount(prog.upload?.size ?? p.file?.file_size ?? 0) + FINISH_UNITS + 1;
      if (!PARTS_LOST.test(reason) || k >= TICK_UPLOADS || left(run) < need || timeUp(run)) throw err;
      console.warn('🔁 [Mirror] ' + row.tg_message_id + ': parts lost on ' + hostOf(host) + ' (' + reason.slice(0, 80) + '), uploading again');
      delete prog.file;
      prog.upload = { file_id: randomLong(), done: 0, ...(path ? { path } : {}) };
      const up = await uploadFile(run, p, prog, { md5: p.type !== 'photo' });
      if (up === 'paused' || up === 'too_big') throw err;
      prog.file = up;
    }
  }
}

const SELF = { _: 'inputPeerSelf' };
const DROP_AUTHOR = 1 << 11;
export const K_NO_DROP_AUTHOR = 'mirror_no_drop_author';
const NOT_A_FLAG_PROBLEM = /FLOOD_WAIT|Timeout|AbortError|NetworkError|network connection|fetch failed|HTTP 5\d\d|RANDOM_ID/;

/** The ways a staged copy gets into the channel; after a way that gave no channel message (verified), the next one is tried. */
export type Way = 'fwd_drop' | 'fwd' | 'media';
export const K_FWD_WAY = 'mirror_fwd_way';
const WAY_ORDER: Way[] = ['fwd_drop', 'fwd', 'media'];
const WAY_FA: Record<Way, string> = { fwd_drop: 'فوروارد بدون نام فرستنده', fwd: 'فوروارد', media: 'ارسال مستقیم رسانه' };

/** The way that last worked first, then the others in the default order. */
export async function wayOrder(app: MonshiApp): Promise<Way[]> {
  const saved = await app.ctx.getState(K_FWD_WAY);
  const noDrop = (await app.ctx.getState(K_NO_DROP_AUTHOR)) === '1';
  const first: Way = (WAY_ORDER as string[]).includes(saved ?? '') ? (saved as Way) : noDrop ? 'fwd' : 'fwd_drop';
  return [first, ...WAY_ORDER.filter((w) => w !== first)];
}

interface Delivery {
  label: string;
  selfIds: number[];
  /** random ids of the first way (stored in the row: a lost answer retried → RANDOM_ID_DUPLICATE); later ways use new ones */
  rids: string[];
  /** way «media»: sendMedia/sendMultiMedia of the staged media straight to the channel */
  media: (rids: string[]) => Promise<any | null>;
  /** looks for our message(s) in the channel's latest ones */
  verify: () => Promise<number[] | null>;
  /** called before the 2nd+ way: the first may still land, so the row must verify before any retry */
  onFallback: () => Promise<void>;
}

/** Errors that end the whole attempt (another way would not help, or the caller handles them). */
const ATTEMPT_ERRORS = /FLOOD_WAIT|Timeout|AbortError|NetworkError|network connection|fetch failed|^HTTP|MESSAGE_ID_INVALID|MESSAGE_EMPTY|MESSAGE_IDS_EMPTY/;

/**
 * Gets the staged copies into the channel: tries the ways (the one that last worked first), each time verifying in the
 * channel's history whether it really created the message — and only then moving on, so nothing is posted twice.
 * Null = no way produced a confirmed channel message (the staged copies are kept).
 */
async function deliverStaged(run: Run, d: Delivery): Promise<{ ids: number[]; rids: string[]; way: Way } | null> {
  const order = await wayOrder(run.app);
  const peer = eitaaPeer(run.cfg.eitaa!);
  let rids = d.rids;
  let dropRefused = '';
  let burnt = false;
  for (let i = 0; i < order.length; i++) {
    const way = order[i];
    if (left(run) < (way === 'media' ? 5 : 3)) {
      console.warn('⚠️ [Mirror] ' + d.label + ': no budget left for way ' + way + ' (' + left(run) + ')');
      return null;
    }
    if (burnt) {
      // the previous way may have used up its random ids without posting: new ones, and the row must verify before any retry
      rids = d.rids.map(() => randomLong());
      burnt = false;
      await d.onFallback();
    }
    console.log('↪️ [Mirror] ' + d.label + ': way ' + way + (i ? ' (fallback ' + i + ')' : '') + ' — staged ' + d.selfIds.join(','));
    let r: any;
    try {
      r = way === 'media'
        ? await d.media(rids)
        : await send(run, 'messages.forwardMessages', { flags: way === 'fwd_drop' ? DROP_AUTHOR : 0, from_peer: SELF, id: d.selfIds, random_id: rids, to_peer: peer });
    } catch (err) {
      const reason = errText(err);
      // only an RPC refusal (an error code) can be about the way; network trouble, floods, channel errors end the attempt
      if (err instanceof BudgetExceededError || !/^[A-Z][A-Z0-9_]{3,}/.test(reason) || ATTEMPT_ERRORS.test(reason) || PERMANENT.test(reason)) throw err;
      console.warn('⚠️ [Mirror] ' + d.label + ': way ' + way + ' refused: ' + reason);
      if (way === 'fwd_drop') dropRefused = reason;
      continue;
    }
    let ids = r === null ? rids.map(() => null) : sentIds(r, rids);
    if (!ids.some((x) => typeof x === 'number')) {
      console.warn('⚠️ [Mirror] ' + d.label + ': way ' + way + ' answered without a message id: ' + replyShape(r));
      const found = await d.verify();
      if (!found) {
        console.warn('❌ [Mirror] ' + d.label + ': way ' + way + ' did not post (not in the channel)');
        burnt = true;
        continue;
      }
      ids = found;
    }
    console.log('✅ [Mirror] ' + d.label + ': way ' + way + ' worked → ' + ids.join(','));
    if ((await run.app.ctx.getState(K_FWD_WAY)) !== way) await run.app.ctx.setState(K_FWD_WAY, way);
    if (way === 'fwd' && dropRefused) {
      await run.app.ctx.setState(K_NO_DROP_AUTHOR, '1');
      await tellOwner(run, 'ℹ️ ایتا «فوروارد بدون نام فرستنده» را قبول نکرد (' + dropRefused + ')؛ از این به بعد پست‌های عکس/فایل در کانال ایتا با برچسب «فوروارد شده» منتشر می‌شوند.');
    } else if (way === 'media' && i > 0) {
      await tellOwner(run, 'ℹ️ فوروارد در ایتا جواب نداد؛ این پست با «' + WAY_FA.media + '» منتشر شد و از این به بعد همین روش اول امتحان می‌شود.', { silent: true });
    }
    return { ids: ids as number[], rids, way };
  }
  return null;
}

/** The media of a staged Saved Messages copy as an inputMedia (1 call). */
async function stagedMedia(run: Run, selfId: number): Promise<Record<string, unknown>> {
  const h = await call(run.app, run.s, 'messages.getMessages', { id: [{ _: 'inputMessageID', id: selfId }] });
  const media = storedMedia((h?.messages ?? []).find((m: any) => m?.id === selfId)?.media);
  if (!media) throw new EitaaError('staged copy ' + selfId + ' has no media (' + (h?._ ?? '?') + ')');
  return media;
}

/** The staged copies are removed from Saved Messages; a failure only warns. */
async function deleteSelf(run: Run, selfIds: number[]): Promise<void> {
  if (left(run) < 2) return console.warn('⚠️ [Mirror] Saved Messages copies ' + selfIds.join(',') + ' kept (call budget)');
  await call(run.app, run.s, 'messages.deleteMessages', { flags: 1, id: selfIds }).catch((err) =>
    console.warn('⚠️ [Mirror] Saved Messages copies ' + selfIds.join(',') + ' not deleted: ' + errText(err)));
}

/** uploadMedia on the parts' upload host (to Saved Messages); lost parts → upload again under a new file id, in this tick. */
async function uploadMediaSelf(run: Run, p: MirrorPayload, prog: Progress, file: Record<string, unknown>): Promise<Record<string, unknown>> {
  for (let k = 1; ; k++) {
    const host = uploadEndpoint(String(file.id));
    console.log('📨 [Mirror] uploadMedia ' + p.message_id + ' → ' + hostOf(host) + ' file ' + file.id + ' (upload ' + k + ')');
    try {
      const m = await call(run.app, run.s, 'messages.uploadMedia', { peer: SELF, media: uploadedMedia(p, file) }, host);
      const media = storedMedia(m);
      if (!media) throw new EitaaError('uploadMedia: unexpected reply ' + m?._);
      return media;
    } catch (err) {
      const reason = errText(err);
      const path = prog.upload?.path;
      delete prog.upload; // never the same file id again
      if (!PARTS_LOST.test(reason) || k >= TICK_UPLOADS || left(run) < partCount(p.file?.file_size ?? 0) + FINISH_UNITS + 1 || timeUp(run)) throw err;
      console.warn('🔁 [Mirror] ' + p.message_id + ': parts lost on ' + hostOf(host) + ' (' + reason.slice(0, 80) + '), uploading again');
      prog.upload = { file_id: randomLong(), done: 0, ...(path ? { path } : {}) };
      const up = await uploadFile(run, p, prog, { md5: p.type !== 'photo' });
      if (up === 'paused' || up === 'too_big') throw err;
      file = up;
    }
  }
}

// ─── an album ───────────────────────────────────────────────────────────────

async function processAlbum(run: Run, first: MirrorRow): Promise<void> {
  const { db } = run;
  let group = await db.openGroup(first.tg_chat_id, first.media_group_id!);
  // an album already being sent keeps its leader and its items: one that arrived late (even with a lower id) is not
  // added to it now — it would be marked sent without being posted, or the album restarted with new random ids
  const sendingRow = group.find((g) => g.status === 'sending' && parseProgress(g.progress).album);
  if (sendingRow) {
    const members = new Set(parseProgress(sendingRow.progress).album!.members);
    group = group.filter((g) => members.has(g.id));
  }
  if (!group.length) return;
  const now = nowMs(run);
  if (!sendingRow && now - Math.max(...group.map((g) => g.created_at)) < ALBUM_WAIT_MS) return; // more items may still come
  const leader = sendingRow ?? group[0];
  if (leader.next_at > now) return; // backing off after an error
  if (!(await db.claim(leader.id, now, LEASE_MS))) return;
  if (group.length === 1 && !sendingRow) return processPost(run, leader, true);

  const progs = new Map(group.map((g) => [g.id, parseProgress(g.progress)]));
  const payloads = new Map(group.map((g) => [g.id, JSON.parse(g.payload) as MirrorPayload]));
  const lp = progs.get(leader.id)!;
  let current = leader;
  try {
    if (leader.status !== 'sending') {
      for (const item of group) {
        current = item;
        const prog = progs.get(item.id)!;
        const p = payloads.get(item.id)!;
        if (prog.media || prog.excluded) continue;
        if (p.type === 'unsupported' || !p.file) prog.excluded = 'unsupported';
        else if (tooBigToDownload(p)) prog.excluded = 'too_big';
        else {
          const r = await uploadFile(run, p, prog, { md5: p.type !== 'photo' });
          if (r === 'paused') {
            await db.save(item.id, { progress: JSON.stringify(prog) }, nowMs(run));
            if (item.id !== leader.id) await db.save(leader.id, { lease_until: 0 }, nowMs(run));
            else await db.save(leader.id, { progress: JSON.stringify(prog), lease_until: 0 }, nowMs(run));
            return;
          }
          if (r === 'too_big') prog.excluded = 'too_big';
          else {
            if (left(run) < 2 + FINISH_UNITS) return void (await db.save(leader.id, { lease_until: 0 }, nowMs(run)));
            prog.media = await uploadMediaSelf(run, p, prog, r);
            delete prog.upload;
          }
        }
        await db.save(item.id, { progress: JSON.stringify(prog) }, nowMs(run));
        if (left(run) < FINISH_UNITS + 1 || timeUp(run)) return void (await db.save(leader.id, { lease_until: 0 }, nowMs(run)));
      }
      current = leader;
      const included = group.filter((g) => progs.get(g.id)!.media).map((g) => g.id);
      lp.album = { items: included, random_ids: included.map(() => randomLong()), members: group.map((g) => g.id) };
      if (!included.length) lp.album.random_ids = [randomLong()];
      lp.eitaa = run.cfg.eitaa!.id;
      await db.save(leader.id, { status: 'sending', progress: JSON.stringify(lp) }, nowMs(run));
    }
    const album = lp.album!;
    // texts of items that couldn't go in: the first one becomes the caption when the first album item has none
    const excluded = group.find((g) => progs.get(g.id)!.excluded && payloads.get(g.id)!.text.trim());
    const excludedText = excluded ? payloads.get(excluded.id)! : undefined;
    const peer = eitaaPeer(run.cfg.eitaa!);
    const checkText = excludedText ? textParams(run, excludedText).message : '';
    const spec = (since: number) => ({ since, count: album.items.length || 1, media: album.items.length > 0, text: album.items.length ? '' : checkText });
    let pre: (number | null)[] | null = null;
    // an earlier try may have reached the channel without us learning its ids: look there before sending again
    if (lp.unconf && lp.fwd_at !== undefined) {
      const found = await findPosted(run, spec(lp.fwd_at));
      if (found) {
        console.log('✅ [Mirror] album ' + leader.tg_message_id + ' verified in the channel (' + found.join(',') + ')');
        pre = found;
        if (album.self_ids) await deleteSelf(run, album.self_ids);
      } else {
        album.random_ids = album.random_ids.map(() => randomLong());
        lp.unconf = false;
        delete lp.fwd_at;
      }
    }
    const singlesFor = (rids: string[]) => album.items.map((id, i) => {
      const p = payloads.get(id)!;
      const t = textParams(run, i === 0 && !p.text.trim() && excludedText ? excludedText : p);
      return { _: 'inputSingleMedia', flags: t.entities ? 1 : 0, media: progs.get(id)!.media, random_id: rids[i], message: t.message, ...(t.entities ? { entities: t.entities } : {}) };
    });
    const postSingles = (to: unknown, single: ReturnType<typeof singlesFor>) => single.length === 1
      ? send(run, 'messages.sendMedia', { flags: single[0].flags ? 8 : 0, peer: to, media: single[0].media, message: single[0].message, random_id: single[0].random_id, ...(single[0].entities ? { entities: single[0].entities } : {}) })
      : send(run, 'messages.sendMultiMedia', { flags: 0, peer: to, multi_media: single });
    let delivered: { ids: number[]; rids: string[] } | null = null;
    let r;
    if (pre) {
      // already in the channel
    } else if (!album.items.length) {
      if (excludedText) {
        lp.fwd_at ??= nowSec(run);
        const t = textParams(run, excludedText);
        r = await send(run, 'messages.sendMessage', { flags: t.entFlag, peer, message: t.message, random_id: album.random_ids[0], ...(t.entities ? { entities: t.entities } : {}) });
      }
    } else {
      if (!album.self_ids) {
        // staged in Saved Messages as one album, then forwarded in one call (it stays grouped)
        const selfRids = album.items.map(() => randomLong());
        const s = await postSingles(SELF, singlesFor(selfRids));
        const selfIds = s ? sentIds(s, selfRids) : [];
        if (selfIds.length !== album.items.length || selfIds.some((x) => typeof x !== 'number')) throw new EitaaError('staging: Saved Messages ids unknown (' + (s?._ ?? 'duplicate') + ')');
        album.self_ids = selfIds as number[];
        lp.fwd_at ??= nowSec(run);
        await db.save(leader.id, { progress: JSON.stringify(lp) }, nowMs(run)); // before the forward: a retry forwards the same copies
      } else if (lp.fwd_at === undefined) {
        lp.fwd_at = nowSec(run);
        await db.save(leader.id, { progress: JSON.stringify(lp) }, nowMs(run));
      }
      const selfIds = album.self_ids;
      delivered = await deliverStaged(run, {
        label: 'album ' + leader.tg_message_id, selfIds, rids: album.random_ids,
        media: (rids) => postSingles(peer, singlesFor(rids)),
        verify: () => findPosted(run, spec(lp.fwd_at!)),
        onFallback: async () => {
          lp.unconf = true;
          await db.save(leader.id, { progress: JSON.stringify(lp) }, nowMs(run));
        },
      });
      if (!delivered) {
        if (await unconfirmed(run, leader, lp, payloads.get(leader.id)!)) {
          await db.markFailed(group.filter((g) => g.id !== leader.id).map((g) => g.id), 'album failed', nowMs(run));
        }
        return;
      }
      album.random_ids = delivered.rids;
    }
    let ids: (number | null)[] = pre ?? delivered?.ids ?? (r === undefined ? [] : r === null ? album.random_ids.map(() => null) : sentIds(r, album.random_ids));
    if (!pre && !delivered && (album.items.length || r !== undefined) && !ids.some((x) => typeof x === 'number')) {
      lp.fwd_at ??= nowSec(run);
      console.warn('⚠️ [Mirror] album ' + leader.tg_message_id + ': answer without message ids: ' + replyShape(r === undefined ? {} : r));
      const found = await findPosted(run, spec(lp.fwd_at));
      if (!found) {
        if (await unconfirmed(run, leader, lp, payloads.get(leader.id)!)) {
          await db.markFailed(group.filter((g) => g.id !== leader.id).map((g) => g.id), 'album failed', nowMs(run));
        }
        return;
      }
      console.log('✅ [Mirror] album ' + leader.tg_message_id + ' verified in the channel (' + found.join(',') + ')');
      ids = found;
    }
    if (!pre && album.self_ids) await deleteSelf(run, album.self_ids); // only now that the channel copy is confirmed
    const idOf = new Map<number, (number | null)[]>();
    if (album.items.length) album.items.forEach((id, i) => idOf.set(id, [ids[i] ?? null]));
    else if (ids.length) idOf.set(leader.id, [ids[0] ?? null]);
    await db.markAlbumSent(group.map((g) => ({ id: g.id, ids: idOf.get(g.id) ?? [], leaderOf: g.id === leader.id ? undefined : leader.id })), nowMs(run));
    const lead = payloads.get(album.items[0] ?? leader.id)!;
    const caption = lead.text.trim() ? lead.text : excludedText?.text ?? '';
    if (album.items.length || ids.length) await published(run, leader.id, { ...lead, text: caption }, ids, album.items.length > 1 ? album.items.length : 0);
    for (const g of group) {
      const why = progs.get(g.id)!.excluded;
      if (why) await tellOwner(run, manualNotice(payloads.get(g.id)!, why, false));
    }
  } catch (err) {
    if (current.id !== leader.id) await db.save(current.id, { progress: JSON.stringify(progs.get(current.id)) }, nowMs(run)).catch(() => {});
    if (await failed(run, leader, lp, payloads.get(leader.id)!, err)) {
      await db.markFailed(group.filter((g) => g.id !== leader.id).map((g) => g.id), 'album failed', nowMs(run));
    }
  }
}

// ─── a file the owner sends to Saved Messages ───────────────────────────────

export const K_SAVED_PENDING = 'mirror_saved_pending';
const K_DOC_OK = (ext: string) => 'saved_doc_ok:' + (ext || '-');

interface SavedProgress extends Progress { variant?: number; tried?: string[]; relost?: boolean }

/**
 * /eitaa on a document: the file goes to the account's own Saved Messages as a document, original name kept. Eitaa
 * refuses some types lately, so the ways in docVariants are tried in order (the one that last worked for this
 * extension first); each try is a fresh upload. Resumable like a post (big files take several ticks).
 */
async function processSaved(run: Run, row: MirrorRow): Promise<void> {
  const { db } = run;
  if (!(await db.claim(row.id, nowMs(run), LEASE_MS))) return;
  const p: MirrorPayload = JSON.parse(row.payload);
  const prog = parseProgress(row.progress) as SavedProgress;
  const name = fileName(p);
  const ext = extOf(name);
  const all = docVariants(name, p.file?.mime_type);
  const best = await run.app.ctx.getState(K_DOC_OK(ext));
  const variants = best ? [...all.filter((v) => v.label === best), ...all.filter((v) => v.label !== best)] : all;
  prog.variant ??= 0;
  prog.tried ??= [];
  try {
    while (prog.variant < variants.length) {
      const v = variants[prog.variant];
      if (!prog.file) {
        const r = await uploadFile(run, p, prog, { name: v.upName ?? v.name, prep: v.zip ? (b) => zipOne(name, b) : undefined, md5: true });
        if (r === 'paused') return void (await db.save(row.id, { progress: JSON.stringify(prog), lease_until: 0 }, nowMs(run)));
        if (r === 'too_big') {
          await db.save(row.id, { status: 'skipped', error: 'too_big', lease_until: 0 }, nowMs(run));
          return void (await tellOwner(run, '⚠️ فایل «' + name + '» بیشتر از ۲۰ مگابایت است و ربات تلگرام نمی‌تواند دانلودش کند.'));
        }
        prog.file = r;
      }
      const host = uploadEndpoint(String(prog.file.id));
      console.log('📨 [Mirror] saved doc «' + name + '» as ' + v.label + ' → ' + hostOf(host) + ' file ' + prog.file.id);
      try {
        const rid = randomLong();
        // the owner's caption, and the file name when Eitaa won't show it (no filename attribute)
        const ents = mirrorEntities(p.entities ?? []);
        const message = (p.text ?? '') + (v.noAttr ? (p.text ? '\n\n' : '') + '📄 ' + name : '');
        const res = await call(run.app, run.s, 'messages.sendMedia', { flags: ents.length ? 8 : 0, peer: SELF, media: docMedia(v, prog.file), message, random_id: rid, ...(ents.length ? { entities: ents } : {}) }, host);
        const id = sentIds(res, [rid])[0];
        await db.save(row.id, { status: 'sent', eitaa_msg_ids: JSON.stringify([id]), progress: JSON.stringify({ variant: prog.variant, tried: prog.tried }), lease_until: 0, error: null }, nowMs(run));
        await run.app.ctx.setState(K_DOC_OK(ext), v.label);
        const changed = v.zip
          ? '\n📦 ایتا خود فایل را قبول نکرد؛ زیپ‌شده‌ی آن فرستاده شد (بعد از باز کردن زیپ همان فایل است).'
          : v.name !== name ? '\n✏️ ایتا نام «' + name + '» را قبول نکرد؛ با نام «' + v.name + '» فرستاده شد (محتوا همان است؛ برای باز کردن، پسوند را به حالت اول برگردانید).' : '';
        await tellOwner(run, '✅ فایل «' + v.name + '» در Saved Messages ایتا ذخیره شد.' + changed + (v.noAttr ? '\nℹ️ ' + HTML_OPEN_HINT : '') +
          (prog.tried.length ? '\nروش موفق: ' + v.label + '\nرد شده‌ها:\n' + prog.tried.map((x) => '• ' + x).join('\n') : ''));
        return;
      } catch (err) {
        const reason = errText(err);
        if (/FLOOD_WAIT/.test(reason)) throw err;
        if (!/^[A-Z][A-Z0-9_]{3,}/.test(reason) || /^HTTP/.test(reason)) throw err; // network trouble: retry later, same way
        // a refusal: never this upload again; the same way once more if the parts were only lost, else the next way
        const path = prog.upload?.path;
        delete prog.file;
        delete prog.upload;
        if (path) prog.upload = { file_id: randomLong(), done: 0, path };
        console.warn('⚠️ [Mirror] saved doc «' + name + '» as ' + v.label + ' refused: ' + reason);
        if (PARTS_LOST.test(reason) && !/MEDIA_EMPTY/.test(reason) && !prog.relost) {
          prog.relost = true;
        } else {
          prog.tried.push(v.label + ': ' + reason.slice(0, 80));
          prog.variant += 1;
          prog.relost = false;
        }
        if (left(run) < partCount(p.file?.file_size ?? 0) + FINISH_UNITS || timeUp(run)) {
          return void (await db.save(row.id, { progress: JSON.stringify(prog), lease_until: 0 }, nowMs(run)));
        }
      }
    }
    await db.save(row.id, { status: 'failed', error: 'all ways refused', progress: JSON.stringify(prog), lease_until: 0 }, nowMs(run));
    await tellOwner(run, '❌ ایتا فایل «' + name + '» را به هیچ روشی قبول نکرد:\n' + prog.tried.map((x) => '• ' + x).join('\n'));
  } catch (err) {
    await failed(run, row, prog, p, err);
  }
}

// ─── edits ──────────────────────────────────────────────────────────────────

async function processEdit(run: Run, row: MirrorRow): Promise<void> {
  const { db } = run;
  if (!(await db.claim(row.id, nowMs(run), LEASE_MS))) return;
  const p: MirrorPayload = JSON.parse(row.payload);
  try {
    const orig = await db.post(row.tg_chat_id, row.tg_message_id);
    const done = (status: 'sent' | 'skipped', error: string | null = null, ids: (number | null)[] = []) =>
      db.save(row.id, { status, error, eitaa_msg_ids: JSON.stringify(ids), lease_until: 0 }, nowMs(run));
    if (!orig || ['failed', 'skipped', 'deleted'].includes(orig.status)) return void (await done('skipped', orig ? 'original ' + orig.status : 'no original'));
    const op: MirrorPayload = JSON.parse(orig.payload);
    const mediaChanged = (op.file?.file_unique_id ?? null) !== (p.file?.file_unique_id ?? null);
    if (orig.status !== 'sent') {
      // an album item is busy while its album is claimed or being sent (only the leader holds the lease/status)
      const albumBusy = orig.status === 'pending' && orig.media_group_id
        ? (await db.openGroup(orig.tg_chat_id, orig.media_group_id)).some((g) => g.status === 'sending' || g.lease_until > nowMs(run))
        : false;
      if (orig.status === 'pending' && orig.lease_until <= nowMs(run) && !albumBusy) {
        // not out yet: it goes out with the new content (a new file is uploaded from scratch)
        const keep = parseProgress(orig.progress);
        await db.save(orig.id, { payload: JSON.stringify({ ...p, media_group_id: op.media_group_id }), ...(mediaChanged ? { progress: JSON.stringify({ member_of: keep.member_of }) } : {}) }, nowMs(run));
        return void (await done('sent', 'merged'));
      }
      // being sent right now: look again in a few seconds
      return void (await db.save(row.id, { next_at: nowMs(run) + 10_000, lease_until: 0 }, nowMs(run)));
    }
    const id = (JSON.parse(orig.eitaa_msg_ids ?? '[]') as (number | null)[]).find((x): x is number => typeof x === 'number');
    if (id === undefined) return void (await done('skipped', 'no eitaa id'));
    const ch = await db.channelOf(orig);
    if (ch !== undefined && ch !== run.cfg.eitaa!.id) return void (await done('skipped', 'eitaa channel changed'));
    const t = textParams(run, p);
    if (!t.message.trim() && op.type === 'text') return void (await done('skipped', 'empty text'));
    try {
      await call(run.app, run.s, 'messages.editMessage', {
        flags: (1 << 11) | t.entFlag, peer: eitaaPeer(run.cfg.eitaa!), id, message: t.message, ...(t.entities ? { entities: t.entities } : {}),
      });
    } catch (err) {
      if (!/MESSAGE_NOT_MODIFIED/.test(errText(err))) throw err;
    }
    await db.save(orig.id, { payload: JSON.stringify({ ...p, media_group_id: op.media_group_id }) }, nowMs(run));
    await done('sent', null, [id]);
    if (mediaChanged) {
      await tellOwner(run, '✏️ رسانه‌ی این پست در تلگرام عوض شد. در ایتا فقط متن/کپشن به‌روز شد؛ لطفاً رسانه را دستی در ایتا عوض کنید:\n' + postLink(p), { deleteId: orig.id });
    }
  } catch (err) {
    await failed(run, row, {}, p, err);
  }
}

// ─── failures ───────────────────────────────────────────────────────────────

const PERMANENT = /CHANNEL_INVALID|CHANNEL_PRIVATE|CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|USER_BANNED_IN_CHANNEL|PEER_ID_INVALID|MESSAGE_TOO_LONG|MEDIA_CAPTION_TOO_LONG|MESSAGE_ID_INVALID|MESSAGE_EDIT_TIME_EXPIRED/;

function hint(reason: string): string {
  if (/CHANNEL_INVALID|CHANNEL_PRIVATE|PEER_ID_INVALID/.test(reason)) return 'کانال ایتا در دسترس نیست؛ دوباره /mirror_eitaa را بزنید (اگر اکانت ایتای منشی عوض شده، حتماً).';
  if (/CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|USER_BANNED/.test(reason)) return 'اکانت ایتای منشی ادمین کانال ایتا نیست یا اجازه‌ی ارسال پیام ندارد.';
  if (/CAPTION_TOO_LONG|MESSAGE_TOO_LONG/.test(reason)) return 'متن/کپشن برای ایتا خیلی بلند است؛ دستی منتشر کنید.';
  return 'چند بار تلاش شد و نشد؛ لطفاً دستی منتشر کنید.';
}

/** Records a failed try; true = final (the owner was told). */
async function failed(run: Run, row: MirrorRow, prog: Progress, p: MirrorPayload, err: unknown): Promise<boolean> {
  if (err instanceof BudgetExceededError) throw err;
  const reason = errText(err);
  const now = nowMs(run);
  // an upload whose send failed is never used again: its parts live on one gateway instance and are gone after a
  // failed send (MEDIA_EMPTY on every retry) — the next attempt uploads under a new file id (the random_id stays)
  if (prog.file) {
    delete prog.upload;
    delete prog.file;
  }
  const flood = /FLOOD_WAIT_(\d+)/.exec(reason);
  if (flood) {
    const until = now + Math.max(Number(flood[1]), 5) * 1000;
    await run.db.save(row.id, { progress: JSON.stringify(prog), next_at: until, lease_until: 0 }, now);
    throw new MirrorFlood(until);
  }
  // the uploaded parts are gone or broken on Eitaa's side: upload again
  if (/FILE_PART|FILE_PARTS_INVALID|FILE_ID_INVALID/.test(reason)) {
    delete prog.upload;
    delete prog.file;
  }
  // the staged Saved Messages copy is gone (deleted by hand?): stage again instead of failing for good
  const staleCopy = /MESSAGE_ID_INVALID|MESSAGE_EMPTY|MESSAGE_IDS_EMPTY/.test(reason) && (prog.self_ids || prog.album?.self_ids);
  if (staleCopy) {
    delete prog.self_ids;
    if (prog.album) delete prog.album.self_ids;
  }
  const attempts = row.attempts + 1;
  console.error('❌ [Mirror] ' + row.kind + ' ' + row.tg_message_id + ' attempt ' + attempts + ': ' + reason);
  if ((PERMANENT.test(reason) && !staleCopy) || attempts >= MAX_ATTEMPTS) {
    await run.db.save(row.id, { status: 'failed', attempts, error: reason, progress: JSON.stringify(prog), lease_until: 0 }, now);
    await tellOwner(run, row.kind === 'saved'
      ? '❌ فرستادن فایل «' + fileName(p) + '» به Saved Messages ایتا ناموفق بود.\nعلت: ' + reason
      : '❌ ' + (row.kind === 'edit' ? 'ویرایش' : 'انتشار') + ' این پست در ایتا ناموفق بود.\nعلت: ' + reason + '\n' + hint(reason) + '\n' + postLink(p));
    return true;
  }
  await run.db.save(row.id, { attempts, error: reason, progress: JSON.stringify(prog), next_at: now + backoff(attempts), lease_until: 0 }, now);
  return false;
}
