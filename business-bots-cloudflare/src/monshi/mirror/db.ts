/** mirror_posts (migration 0006): one row per Telegram channel post or edit to copy to Eitaa. Every call = 1 subrequest. */
import type { Db } from '../../lib/budget';

export interface MirrorRow {
  id: number;
  kind: 'post' | 'edit' | 'saved';
  tg_chat_id: number;
  tg_message_id: number;
  edit_date: number;
  media_group_id: string | null;
  payload: string;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'skipped' | 'deleted';
  progress: string | null;
  eitaa_msg_ids: string | null;
  attempts: number;
  next_at: number;
  lease_until: number;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export type RowPatch = Partial<Pick<MirrorRow, 'status' | 'payload' | 'progress' | 'eitaa_msg_ids' | 'attempts' | 'next_at' | 'lease_until' | 'error'>>;

export class MirrorDb {
  constructor(private db: Db) {}

  /** Idempotent (Telegram retries webhooks): false = this post/edit is already queued. */
  async enqueue(kind: 'post' | 'edit' | 'saved', chatId: number, msgId: number, editDate: number, groupId: string | null, payload: string, now: number): Promise<boolean> {
    const r = await this.db.prepare(
      'INSERT OR IGNORE INTO mirror_posts (kind, tg_chat_id, tg_message_id, edit_date, media_group_id, payload, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, \'pending\', ?, ?)',
    ).bind(kind, chatId, msgId, editDate, groupId, payload, now, now).run();
    return r.meta.changes === 1;
  }

  /** Work that is due and not claimed by another worker, oldest first. */
  async due(now: number, limit = 20): Promise<MirrorRow[]> {
    return (await this.db.prepare(
      "SELECT * FROM mirror_posts WHERE status IN ('pending', 'sending') AND next_at <= ? AND lease_until <= ? ORDER BY id LIMIT ?",
    ).bind(now, now, limit).all<MirrorRow>()).results;
  }

  /** The unfinished items of one album, in post order. */
  async openGroup(chatId: number, groupId: string): Promise<MirrorRow[]> {
    return (await this.db.prepare(
      "SELECT * FROM mirror_posts WHERE kind = 'post' AND tg_chat_id = ? AND media_group_id = ? AND status IN ('pending', 'sending') ORDER BY tg_message_id",
    ).bind(chatId, groupId).all<MirrorRow>()).results;
  }

  /** Atomic claim: only one worker (fast poller or cron) works on a row at a time. */
  async claim(id: number, now: number, leaseMs: number): Promise<boolean> {
    const r = await this.db.prepare(
      "UPDATE mirror_posts SET lease_until = ?, updated_at = ? WHERE id = ? AND lease_until <= ? AND status IN ('pending', 'sending')",
    ).bind(now + leaseMs, now, id, now).run();
    return r.meta.changes === 1;
  }

  async save(id: number, patch: RowPatch, now: number): Promise<void> {
    const keys = Object.keys(patch) as (keyof RowPatch)[];
    if (!keys.length) return;
    await this.db.prepare(
      'UPDATE mirror_posts SET ' + keys.map((k) => k + ' = ?').join(', ') + ', updated_at = ? WHERE id = ?',
    ).bind(...keys.map((k) => patch[k] ?? null), now, id).run();
  }

  /** Album sent: every item gets its own Eitaa id in one statement. */
  async markAlbumSent(items: { id: number; ids: (number | null)[]; leaderOf?: number }[], now: number): Promise<void> {
    if (!items.length) return;
    const cases = items.map(() => 'WHEN ? THEN ?').join(' ');
    const progressCases = items.map(() => 'WHEN ? THEN ?').join(' ');
    const args: unknown[] = [];
    for (const it of items) args.push(it.id, JSON.stringify(it.ids));
    const pargs: unknown[] = [];
    for (const it of items) pargs.push(it.id, it.leaderOf === undefined ? null : JSON.stringify({ member_of: it.leaderOf }));
    await this.db.prepare(
      "UPDATE mirror_posts SET status = 'sent', error = NULL, lease_until = 0, eitaa_msg_ids = CASE id " + cases + ' END, ' +
      'progress = COALESCE(CASE id ' + progressCases + ' END, progress), updated_at = ? WHERE id IN (' + items.map(() => '?').join(', ') + ')',
    ).bind(...args, ...pargs, now, ...items.map((i) => i.id)).run();
  }

  async get(id: number): Promise<MirrorRow | null> {
    return this.db.prepare('SELECT * FROM mirror_posts WHERE id = ?').bind(id).first<MirrorRow>();
  }

  /** The original post a Telegram message was mirrored from. */
  async post(chatId: number, msgId: number): Promise<MirrorRow | null> {
    return this.db.prepare("SELECT * FROM mirror_posts WHERE kind = 'post' AND tg_chat_id = ? AND tg_message_id = ? AND edit_date = 0").bind(chatId, msgId).first<MirrorRow>();
  }

  /** A published unit (single post or album leader) and its album members. */
  async unit(id: number): Promise<MirrorRow[]> {
    return (await this.db.prepare(
      "SELECT * FROM mirror_posts WHERE kind = 'post' AND (id = ? OR json_extract(progress, '$.member_of') = ?) ORDER BY tg_message_id",
    ).bind(id, id).all<MirrorRow>()).results;
  }

  /** The other items of a failed album fail with it (else they would be published later as an album of their own). */
  async markFailed(ids: number[], error: string, now: number): Promise<void> {
    if (!ids.length) return;
    await this.db.prepare(
      "UPDATE mirror_posts SET status = 'failed', error = ?, lease_until = 0, updated_at = ? WHERE status IN ('pending', 'sending') AND id IN (" + ids.map(() => '?').join(', ') + ')',
    ).bind(error, now, ...ids).run();
  }

  /**
   * The Eitaa channel id a sent post went to (stored in its progress, or its album leader's); undefined = not recorded.
   * Its Eitaa message ids mean nothing in another channel: an edit or delete there would hit someone else's post.
   */
  async channelOf(row: MirrorRow): Promise<string | undefined> {
    const prog = row.progress ? JSON.parse(row.progress) : {};
    if (prog.eitaa) return String(prog.eitaa);
    if (typeof prog.member_of !== 'number') return undefined;
    const leader = await this.get(prog.member_of);
    const lp = leader?.progress ? JSON.parse(leader.progress) : {};
    return lp.eitaa ? String(lp.eitaa) : undefined;
  }

  /** The posts (not edits) of a channel with these message ids. */
  async postsByIds(chatId: number, msgIds: number[]): Promise<MirrorRow[]> {
    if (!msgIds.length) return [];
    return (await this.db.prepare(
      "SELECT * FROM mirror_posts WHERE kind = 'post' AND edit_date = 0 AND tg_chat_id = ? AND tg_message_id IN (" + msgIds.map(() => '?').join(', ') + ')',
    ).bind(chatId, ...msgIds).all<MirrorRow>()).results;
  }

  /** The failed items of a failed album (they failed together and go again together). */
  async failedGroup(chatId: number, groupId: string): Promise<MirrorRow[]> {
    return (await this.db.prepare(
      "SELECT * FROM mirror_posts WHERE kind = 'post' AND tg_chat_id = ? AND media_group_id = ? AND status = 'failed' ORDER BY tg_message_id",
    ).bind(chatId, groupId).all<MirrorRow>()).results;
  }

  /** Failed → pending again, from scratch; `progress` per row (a kept random_id). Only rows still 'failed' change. */
  async requeue(rows: { id: number; progress: string | null }[], now: number): Promise<number> {
    if (!rows.length) return 0;
    const res = await this.db.batch(rows.map((r) => this.db.prepare(
      "UPDATE mirror_posts SET status = 'pending', attempts = 0, error = NULL, eitaa_msg_ids = NULL, next_at = 0, lease_until = 0, progress = ?, created_at = ?, updated_at = ? WHERE id = ? AND status = 'failed'",
    ).bind(r.progress, now, now, r.id)));
    return res.reduce((n, x) => n + x.meta.changes, 0);
  }

  /** Sent → being sent again (its Eitaa ids were never learnt); the worker looks in the channel first, so nothing is posted twice. */
  async reopen(rows: { id: number; progress: string | null }[], now: number): Promise<number> {
    if (!rows.length) return 0;
    const res = await this.db.batch(rows.map((r) => this.db.prepare(
      "UPDATE mirror_posts SET status = 'sending', attempts = 0, error = NULL, eitaa_msg_ids = NULL, next_at = 0, lease_until = 0, progress = ?, updated_at = ? WHERE id = ? AND status = 'sent'",
    ).bind(r.progress, now, r.id)));
    return res.reduce((n, x) => n + x.meta.changes, 0);
  }

  async markDeleted(ids: number[], now: number): Promise<void> {
    if (!ids.length) return;
    await this.db.prepare(
      "UPDATE mirror_posts SET status = 'deleted', updated_at = ? WHERE id IN (" + ids.map(() => '?').join(', ') + ')',
    ).bind(now, ...ids).run();
  }

  /** Last published units (album members are listed under their leader). */
  async recent(limit = 10): Promise<MirrorRow[]> {
    return (await this.db.prepare(
      "SELECT * FROM mirror_posts WHERE kind = 'post' AND status = 'sent' AND json_extract(progress, '$.member_of') IS NULL ORDER BY id DESC LIMIT ?",
    ).bind(limit).all<MirrorRow>()).results;
  }

  async counts(): Promise<Record<string, number>> {
    const rows = (await this.db.prepare("SELECT status, COUNT(*) AS n FROM mirror_posts WHERE kind <> 'saved' GROUP BY status").all<{ status: string; n: number }>()).results;
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }
}
