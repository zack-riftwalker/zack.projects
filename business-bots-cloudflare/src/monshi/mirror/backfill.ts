/**
 * Mirroring posts that were already in the channel (/mirror_post, /mirror_last). The Bot API can't read a channel's
 * history, so a post's content is fetched by forwarding it to the owner's chat (silently; the copy is deleted right
 * after) and then queued exactly like a live channel_post — same key (channel id + message id), so never twice.
 * Which ids are the latest comes from the channel's public preview page (t.me/s/<username>), which also shows which
 * ids form one album; a private channel falls back to the newest id already stored.
 */
import type { MonshiApp } from '../../apps';
import type { TgChannel } from './config';
import { MirrorDb, type MirrorRow } from './db';
import { extractPost } from './transform';
import { randomLong } from '../eitaa/client';

export const MAX_LAST = 5;
/** Forwards one /mirror_last may make (each costs a Telegram call; the copies go in one deleteMessages). */
const MAX_FORWARDS = 20;

/** «123», «t.me/name/123», «https://t.me/name/123?single», «t.me/c/1234567890/123» → its message id; null = not this channel. */
export function parsePostRef(raw: string, ch: TgChannel): number | null {
  const s = raw.trim();
  if (/^\d{1,10}$/.test(s)) return Number(s);
  const m = /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?(c\/\d+|[A-Za-z0-9_]{3,32})\/(\d{1,10})(?:[/?#].*)?$/i.exec(s);
  if (!m) return null;
  const who = m[1];
  if (who.startsWith('c/')) return '-100' + who.slice(2) === String(ch.id) ? Number(m[2]) : null;
  return ch.username && who.toLowerCase() === ch.username.toLowerCase() ? Number(m[2]) : null;
}

/**
 * t.me/s/<username> HTML → the posts on it, oldest first; each post = its message ids (an album lists all its items,
 * taken from the «…/ID?single» links inside the album).
 */
export function parsePreviewPage(html: string, username: string): number[][] {
  const posts: number[][] = [];
  const name = username.toLowerCase();
  const re = /data-post="([A-Za-z0-9_]+)\/(\d+)"/g;
  const starts = [...html.matchAll(re)].filter((m) => m[1].toLowerCase() === name);
  starts.forEach((m, i) => {
    const block = html.slice(m.index!, starts[i + 1]?.index ?? html.length);
    const ids = new Set<number>([Number(m[2])]);
    for (const s of block.matchAll(/t\.me\/([A-Za-z0-9_]+)\/(\d+)\?single/g)) if (s[1].toLowerCase() === name) ids.add(Number(s[2]));
    const sorted = [...ids].sort((a, b) => a - b);
    if (!posts.some((p) => p.includes(sorted[0]))) posts.push(sorted);
  });
  return posts.sort((a, b) => a[0] - b[0]);
}

export type QueueResult = 'queued' | 'requeued' | 'maybe_sent' | 'exists' | 'error';

// a failure that leaves open whether the send itself got through (timeout, network, server error)
const MAYBE_SENT = /Timeout|AbortError|NetworkError|network connection|fetch failed|HTTP 5\d\d|INTERNAL/i;

/**
 * Failed posts go again from scratch (attempts, upload, error reset). No double post: a single post keeps its
 * random_id, so if an earlier try did get through Eitaa answers RANDOM_ID_DUPLICATE and it is marked sent. An album
 * gets new random ids, so one whose send may have got through (timeout etc.) is NOT re-queued: `unsafe` lists them.
 * Sent posts are never touched.
 */
export async function requeueFailed(app: MonshiApp, ch: TgChannel, rows: MirrorRow[]): Promise<{ requeued: number; unsafe: number[] }> {
  const db = new MirrorDb(app.raw);
  const seen = new Set<number>();
  const out: { id: number; progress: string | null }[] = [];
  const unsafe: number[] = [];
  for (const r of rows) {
    if (r.status !== 'failed' || seen.has(r.id)) continue;
    const unit = r.media_group_id ? await db.failedGroup(ch.id, r.media_group_id) : [r];
    if (!unit.some((u) => u.id === r.id)) unit.push(r);
    unit.forEach((u) => seen.add(u.id));
    const progs = unit.map((u) => (u.progress ? JSON.parse(u.progress) : {}));
    const album = progs.find((p) => p.album);
    if (album) {
      if (MAYBE_SENT.test(unit.map((u) => u.error ?? '').join(' '))) {
        unsafe.push(unit[0].tg_message_id);
        continue;
      }
      unit.forEach((u) => out.push({ id: u.id, progress: null }));
      continue;
    }
    unit.forEach((u, i) => out.push({ id: u.id, progress: progs[i].random_id ? JSON.stringify({ random_id: progs[i].random_id }) : null }));
  }
  return { requeued: out.length ? await db.requeue(out, app.apps.now().getTime()) : 0, unsafe };
}

const noIds = (r: MirrorRow): boolean => {
  try {
    const ids = JSON.parse(r.eitaa_msg_ids ?? 'null');
    return Array.isArray(ids) && !ids.some((x) => typeof x === 'number');
  } catch {
    return false;
  }
};

/**
 * A post marked sent whose Eitaa message id was never learnt (a null forward answer) may not be in the channel at all.
 * It is opened again: the worker looks in the channel first (no double post), else sends it again
 * or from Telegram. Single posts only (a sent album keeps no media to send again). Returns the number of rows reopened.
 */
export async function reopenUnconfirmed(app: MonshiApp, rows: MirrorRow[]): Promise<number> {
  const db = new MirrorDb(app.raw);
  const now = app.apps.now().getTime();
  const done = new Set<number>();
  const out: { id: number; progress: string | null }[] = [];
  for (const r of rows) {
    if (r.kind !== 'post' || r.status !== 'sent' || done.has(r.id)) continue;
    const prog = r.progress ? JSON.parse(r.progress) : {};
    if (r.media_group_id || prog.album || typeof prog.member_of === 'number' || !noIds(r)) continue; // albums keep no media to send again
    done.add(r.id);
    prog.unconf = true;
    prog.random_id = randomLong(); // the old one is probably burnt (RANDOM_ID_DUPLICATE → no id)
    prog.fwd_at = Math.floor(r.updated_at / 1000) - 300; // looked for in the channel first
    delete prog.self_ids; // the staged copy was deleted when it was "sent"
    out.push({ id: r.id, progress: JSON.stringify(prog) });
  }
  return out.length ? db.reopen(out, now) : 0;
}

/** Forwards a post to the owner's chat (silently) to read its content; the caller deletes the copy. */
async function readPost(app: MonshiApp, ch: TgChannel, id: number): Promise<{ msg: any; copy: number } | { error: string }> {
  try {
    const msg: any = await app.api.forwardMessage(app.cfg.adminId, ch.id, id, { disable_notification: true });
    return { msg, copy: msg.message_id };
  } catch (err: any) {
    return { error: String(err?.description ?? err?.message ?? err).slice(0, 150) };
  }
}

async function enqueueRead(app: MonshiApp, ch: TgChannel, id: number, msg: any, group: string | null): Promise<boolean> {
  const p = extractPost({ ...msg, chat: { id: ch.id, title: ch.title, username: ch.username }, message_id: id, media_group_id: group ?? msg.media_group_id ?? undefined });
  return new MirrorDb(app.raw).enqueue('post', ch.id, id, 0, p.media_group_id ?? null, JSON.stringify(p), app.apps.now().getTime());
}

async function deleteCopies(app: MonshiApp, copies: number[]): Promise<void> {
  if (!copies.length) return;
  await app.api.deleteMessages(app.cfg.adminId, copies).catch((err: any) => console.warn('⚠️ [Mirror] forwarded copies not deleted:', err?.description ?? err?.message));
}

/** /mirror_post: one existing post. */
export async function mirrorOne(app: MonshiApp, ch: TgChannel, id: number): Promise<{ result: QueueResult; error?: string }> {
  const existing = await new MirrorDb(app.raw).post(ch.id, id);
  if (existing?.status === 'failed') {
    const r = await requeueFailed(app, ch, [existing]);
    return { result: r.unsafe.length ? 'maybe_sent' : r.requeued ? 'requeued' : 'exists' };
  }
  if (existing?.status === 'sent' && (await reopenUnconfirmed(app, [existing])) > 0) return { result: 'requeued' };
  if (existing) return { result: 'exists' };
  const r = await readPost(app, ch, id);
  if ('error' in r) return { result: 'error', error: r.error };
  await deleteCopies(app, [r.copy]);
  return { result: (await enqueueRead(app, ch, id, r.msg, null)) ? 'queued' : 'exists' };
}

/** The latest posts' ids (albums grouped), oldest first; from the public page, else the newest stored id downwards. */
async function latestPosts(app: MonshiApp, ch: TgChannel, n: number): Promise<{ posts: number[][]; fromPage: boolean } | { error: string }> {
  if (ch.username) {
    try {
      app.apps.budget.take();
      const res = await app.apps.fetch('https://t.me/s/' + ch.username, { headers: { 'user-agent': 'Mozilla/5.0' } });
      if (res.ok) {
        const posts = parsePreviewPage(await res.text(), ch.username);
        if (posts.length) return { posts: posts.slice(-n), fromPage: true };
      }
    } catch (err) {
      console.warn('⚠️ [Mirror] t.me/s read failed:', err instanceof Error ? err.message : err);
    }
  }
  const row = await app.raw.prepare("SELECT MAX(tg_message_id) AS id FROM mirror_posts WHERE tg_chat_id = ? AND kind = 'post'").bind(ch.id).first<{ id: number | null }>();
  if (!row?.id) return { error: 'شماره‌ی آخرین پست معلوم نیست؛ با /mirror_post <لینک پست> یکی‌یکی بفرستید.' };
  // no album info here: ids one by one, newest first (gaps = deleted posts are skipped by the forward failing)
  return { posts: Array.from({ length: Math.min(MAX_FORWARDS, n * 4) }, (_x, i) => [row.id! - i]).filter((p) => p[0] > 0).reverse(), fromPage: false };
}

export interface LastReport { queued: number; requeued: number; exists: number; failed: string[]; posts: number; unsafe: number[] }

/** /mirror_last N: the last N posts, queued oldest first (so they appear on Eitaa in the same order). */
export async function mirrorLast(app: MonshiApp, ch: TgChannel, n: number): Promise<LastReport | { error: string }> {
  const latest = await latestPosts(app, ch, n);
  if ('error' in latest) return latest;
  const { posts: found, fromPage } = latest;
  // posts already known are not read again: failed ones are re-queued, the rest (sent / in the queue) left alone
  const known = await new MirrorDb(app.raw).postsByIds(ch.id, found.flat());
  const knownIds = new Set(known.map((k) => k.tg_message_id));
  const again = await requeueFailed(app, ch, known);
  again.requeued += await reopenUnconfirmed(app, known);
  const read: { id: number; msg: any; group: string | null }[] = [];
  const copies: number[] = [];
  const failed: string[] = [];
  let forwards = 0;
  const groups = new Set<string>();
  // newest first, so a budget cut keeps the latest ones; queued oldest first below
  for (const post of [...found].reverse()) {
    if (!fromPage && groups.size >= n) break;
    const group = post.length > 1 ? 'fwd:' + ch.id + ':' + post[0] : null;
    if (post.some((id) => knownIds.has(id))) {
      groups.add('known:' + post[0]);
      continue;
    }
    for (const id of post) {
      if (forwards >= MAX_FORWARDS || app.apps.budget.remaining() < 8) break;
      forwards += 1;
      const r = await readPost(app, ch, id);
      if ('error' in r) {
        if (fromPage) failed.push(id + ': ' + r.error);
        continue;
      }
      copies.push(r.copy);
      read.push({ id, msg: r.msg, group });
      groups.add(group ?? r.msg.media_group_id ?? 'single:' + id);
    }
  }
  await deleteCopies(app, copies);
  let queued = 0;
  let exists = known.filter((k) => k.status !== 'failed').length;
  for (const r of read.sort((a, b) => a.id - b.id)) {
    if (app.apps.budget.remaining() < 2) break;
    if (await enqueueRead(app, ch, r.id, r.msg, r.group)) queued += 1;
    else exists += 1;
  }
  return { queued, requeued: again.requeued, exists, failed, posts: groups.size, unsafe: again.unsafe };
}
