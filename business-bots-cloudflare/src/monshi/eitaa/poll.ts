/**
 * Stage 1 of Monshi on Eitaa: every cron minute pull new private messages of the logged-in Eitaa account and hand
 * each customer message to the owner (same notification + reply bridge as Telegram). No automatic replies yet.
 */
import type { MonshiApp } from '../../apps';
import { notifyAdmin } from '../handlers/business';
import { notifyAll } from '../handlers/common';
import * as rules from '../services/rules';
import { InputFile } from 'grammy';
import { autoReply, loadAutoState, ownerCommand, receiptProduct, type AutoState } from './auto';
import { formatPrice } from '../../lib/time';
import { normalizeKeyword, toEitaaEntities } from './menu';
import type { MessageEntity } from 'grammy/types';
import { utcIsoNow } from '../../lib/time';
import { call, EITAA_BCID, eitaaChatId, eitaaUserId, EitaaError, messageType, randomLong } from './client';
import { loadSession, SESSION_KEY, updateSession, type EitaaSession } from './session';

/**
 * Worst-case subrequests for one customer message: saveMessage, saveEitaaPeer, upsertCustomer (3-statement batch),
 * then per staff account one send + one notify-link statement, plus creating its topic (2) when topics are on.
 */
function perMessageBudget(app: MonshiApp, topics: boolean, auto: boolean): number {
  // a receipt (auto only): reply_log lookup + photo download + a text resend per staff account if the photo won't send
  return 5 + app.cfg.allNotifyIds.length * (topics ? 4 : 2) + (auto ? AUTO_REPLY_UNITS + 2 + app.cfg.allNotifyIds.length : 0);
}

/**
 * Extra worst case of the auto-reply for one message: rate-limit count (1) + up to 2 replies (new customer: menu + product)
 * of claim 2 (getAutoReplySentAt + claimAutoReply) + send 2 (getEitaaAccessHash + Eitaa call) + save 2 = 13, plus 3
 * when the Eitaa token refreshes mid-send. The one product read per poll is taken before the loop.
 */
const AUTO_REPLY_UNITS = 18; // + 2: each reply is stored before the send and gets its real id after; + 2: one send retry each
// An owner keyword typed in the Eitaa app (ownerCommand) is cheaper: card read 1 + one reply (save, access hash, send,
// retry, token refresh 3, real id, reply_log) = 10 on top of the owner path's own 3, so it fits the same per-message budget.

// subrequests left for the jobs that run after this poll in the same cron tick
export const CRON_RESERVE = 15;

// Eitaa's own service account (Telegram's id; Eitaa is a fork — unverified): its «your login code is …» must never be
// shown to staff or stored. The flags and the text check below catch it if the id differs.
const SERVICE_USER_IDS = new Set(['777000']);
const LOGIN_CODE_TEXT = /(کد|code)[^\n]{0,40}(ورود|login|تایید|تأیید)[\s\S]{0,80}ایتا|eitaa[\s\S]{0,80}(login|verification) code/i;

/** Owner gets one Telegram alert per day while the Eitaa connection keeps failing. */
async function alertOnce(app: MonshiApp, err: unknown): Promise<void> {
  const day = utcIsoNow(app.apps.now()).slice(0, 10);
  if ((await app.ctx.getState('eitaa_alert_day')) === day) return;
  const reason = err instanceof Error ? err.message : String(err);
  const sent = await notifyAll(app, '⚠️ اتصال منشی به ایتا خطا دارد: ' + reason.slice(0, 200) + '\n\nاگر ادامه داشت دوباره وصل شوید: /eitaa', undefined, 'system');
  if (sent.length) await app.ctx.setState('eitaa_alert_day', day); // nobody got it → try again next minute
}

/**
 * One poll. `reserve` = subrequests kept for jobs after it in the same invocation (none in the fast poller).
 * Returns the seconds Eitaa asked us to wait (FLOOD_WAIT), so the caller can back off.
 */
export async function pollEitaa(app: MonshiApp, reserve = CRON_RESERVE): Promise<number | void> {
  const s = await loadSession(app);
  if (!s) {
    // a stored session that can't be decrypted (WEBHOOK_SECRET changed) must not go quiet
    if (await app.ctx.getState(SESSION_KEY)) await alertOnce(app, new EitaaError('توکن ذخیره‌شده قابل رمزگشایی نیست'));
    return;
  }
  try {
    if (s.pts === undefined) {
      // normally set at login; this is the fallback when that call failed
      await resetCursor(app, s);
      return;
    }
    const diff = await call(app, s, 'updates.getDifference', { flags: 0, pts: s.pts, date: s.date, qts: s.qts });
    if (diff._ === 'updates.differenceEmpty') return;
    if (diff._ === 'updates.differenceTooLong') {
      // Eitaa won't list what was missed: start over from now and tell the owner to look in the app
      await resetCursor(app, s);
      await notifyAll(app, '⚠️ تعداد پیام‌های عقب‌افتاده‌ی ایتا خیلی زیاد بود و ایتا آن‌ها را تحویل نداد.\nممکن است چند پیام اینجا نیامده باشد؛ لطفاً داخل اپ ایتا چک کنید.', undefined, 'system');
      return;
    }
    // anything else unknown must alert instead of silently stopping (that's how an expired token went unnoticed)
    const next = diff.state ?? diff.intermediate_state;
    if ((diff._ !== 'updates.difference' && diff._ !== 'updates.differenceSlice') || !next) {
      throw new EitaaError('unexpected getDifference reply: ' + diff._);
    }
    const users = new Map<string, any>((diff.users ?? []).map((u: any) => [String(u.id), u]));
    const autoOn = (await app.ctx.getSetting('eitaa_auto_enabled')) === '1';
    const need = perMessageBudget(app, (await app.ctx.getSetting('topics_enabled')) === '1', autoOn);
    // message ids only grow, so lastId marks what's done: a big backlog advances a few messages per minute
    // without re-reading the handled ones, and the cursor moves once all of them are through
    const todo = (diff.new_messages ?? []).filter((m: any) => m.id > (s.lastId ?? 0)).sort((a: any, b: any) => a.id - b.id);
    // one store read per poll, and only when there is something to answer (a customer message, or a short owner message
    // that may be a keyword command); null = the feature is off
    const auto = autoOn && todo.some((m: any) => m._ === 'message' && (!m.pFlags?.out || mayBeKeyword(m.message))) ? await loadAutoState(app).catch((err) => {
      // a store (D1) error must not stop customer messages from reaching the owner: carry on with auto-replies off
      console.error('❌ [Eitaa] auto-reply state failed:', err instanceof Error ? err.message : err);
      return null;
    })
    : null;
    for (const [i, m] of todo.entries()) {
      // +1: the cursor write after the loop; the rest of the cron (store jobs, broadcast) keeps its share — except for the
      // first message: with the reserve held back a worst-case message might never fit, and the poll would stall silently
      if (app.apps.budget.remaining() < need + 1 + (i ? reserve : 0)) return void (await updateSession(app, s, { lastId: s.lastId }));
      // Eitaa's own send time vs now: shows how much of a slow reply is Eitaa's delay and how much is ours
      if (m._ === 'message' && !m.pFlags?.out && m.date) console.log('📥 [Eitaa] message seen ' + Math.round(app.apps.now().getTime() / 1000 - m.date) + 's after it was sent');
      // not delivered to anyone: keep it for the next minute
      if (!(await handleMessage(app, s, m, users, auto, reserve))) return void (await updateSession(app, s, { lastId: s.lastId }));
      s.lastId = m.id;
    }
    await updateSession(app, s, { pts: next.pts, date: next.date, qts: next.qts, lastId: s.lastId });
  } catch (err) {
    console.error('❌ [Eitaa] poll failed:', err instanceof Error ? err.message : err);
    if (!(err instanceof EitaaError)) throw err;
    await alertOnce(app, err);
    const flood = /FLOOD_WAIT_(\d+)/.exec(err.message);
    if (flood) return Number(flood[1]);
  }
}

/** Updates cursor = «now» (old history is not imported). */
export async function resetCursor(app: MonshiApp, s: EitaaSession): Promise<void> {
  const st = await call(app, s, 'updates.getState');
  await updateSession(app, s, { pts: st.pts, date: st.date, qts: st.qts });
}

/** cheap pre-check before loading the store: matchMessage only accepts up to 3 words */
const mayBeKeyword = (text: unknown): boolean => typeof text === 'string' && !!text.trim() && normalizeKeyword(text).split(' ').length <= 3;

/** false = a customer message that reached no staff account (its row is removed so the next poll retries it). */
async function handleMessage(app: MonshiApp, s: EitaaSession, m: any, users: Map<string, any>, auto: AutoState | null, reserve = 0): Promise<boolean> {
  const meId = s.me.id;
  // private chats with real users only (no groups/channels, service messages or «saved messages»)
  if (m._ !== 'message' || m.peer_id?._ !== 'peerUser') return true;
  const userId = String(m.peer_id.user_id);
  if (userId === meId) return true;
  const user = users.get(userId);
  const text: string | null = m.message || null;
  if (SERVICE_USER_IDS.has(userId) || user?.pFlags?.bot || user?.pFlags?.support || user?.pFlags?.verified) return true;
  if (!m.pFlags?.out && text && LOGIN_CODE_TEXT.test(text)) return true;
  const chatId = eitaaChatId(userId);
  const type = messageType(m);
  // the reply bridge needs the peer's access hash, whoever wrote first
  if (user?.access_hash) await app.db.saveEitaaPeer(userId, String(user.access_hash));

  if (m.pFlags?.out) {
    // the owner typed in the Eitaa app (or it's our own reply, already stored)
    const ownRow = await app.db.saveMessage(chatId, m.id, 'owner', type, text, EITAA_BCID);
    if (ownRow) {
      // an echo of an auto-reply whose id we never learned looks new: same text sent by us in the last 10 minutes
      const since = utcIsoNow(new Date(app.apps.now().getTime() - 10 * 60 * 1000));
      if (text && (await app.db.hasRecentOutText(chatId, text, since, ownRow))) {
        await app.db.deleteMessageRow(ownRow);
      } else if (type === 'text' && (await ownerCommand(app, auto, chatId, text))) {
        // a keyword command: the bot answered it in this chat. Not a conversation, so the chat is not paused
        // (keywords bypass the pause anyway); the owner did act, so pending messages count as answered.
        await app.db.markChatAnsweredByHuman(chatId);
      } else {
        await app.db.markChatAnsweredByHuman(chatId);
        await rules.pauseChat(app, chatId);
      }
    }
    return true;
  }
  const rowId = await app.db.saveMessage(chatId, m.id, 'in', type, text, EITAA_BCID);
  if (!rowId) return true; // already handled
  const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ') || null;
  const { customer, isNew } = await app.db.upsertCustomer(chatId, null, user?.username ?? null, name);
  // never throws; a failed auto-reply must not hold back the notification
  let reason = (await autoReply(app, auto, { chatId, text, type, isNew, customer, messageId: m.id, reserve })) ?? 'پیام جدید';
  let photo: InputFile | undefined;
  const paid = await receiptProduct(app, auto, chatId, type).catch(() => null);
  if (paid) {
    // like the store bot's receipt: the photo itself reaches the owner, with what it pays for
    reason = '🧾 رسید پرداخت · ' + paid.name.replace(/^[‏‎]+/, '') + ' · ' + formatPrice(paid.price) + ' تومان';
    if (type === 'photo') photo = await downloadPhoto(app, s, m).catch((err) => {
      console.warn('⚠️ [Eitaa] receipt photo download failed:', err instanceof Error ? err.message : err);
      return undefined;
    });
  }
  const delivered = await notifyAdmin(app, { id: Number(userId), first_name: name ?? undefined, username: user?.username }, chatId, type, text, reason, customer, [], photo);
  if (delivered) return true;
  await app.db.deleteMessageRow(rowId);
  return false;
}

const MAX_PHOTO_BYTES = 1 << 20; // one upload.getFile call (its limit)

/** The largest size of a message's photo that fits one getFile call; undefined = no usable size. Throws EitaaError. */
async function downloadPhoto(app: MonshiApp, s: EitaaSession, m: any): Promise<InputFile | undefined> {
  const p = m.media?.photo;
  if (p?._ !== 'photo') return;
  const bytesOf = (z: any): number => (z._ === 'photoSize' ? z.size : z._ === 'photoSizeProgressive' ? Math.max(0, ...z.sizes) : 0);
  const size = (p.sizes ?? []).filter((z: any) => bytesOf(z) > 0 && bytesOf(z) <= MAX_PHOTO_BYTES).sort((a: any, b: any) => bytesOf(b) - bytesOf(a))[0];
  if (!size) return;
  const r = await call(app, s, 'upload.getFile', {
    flags: 0, offset: 0, limit: MAX_PHOTO_BYTES,
    location: { _: 'inputPhotoFileLocation', id: p.id, access_hash: p.access_hash, file_reference: p.file_reference, thumb_size: size.type },
  });
  if (r?._ !== 'upload.file' || !r.bytes?.length) throw new EitaaError('unexpected getFile reply: ' + r?._);
  return new InputFile(new Uint8Array(r.bytes), 'receipt.jpg');
}

const RETRYABLE = /TimeoutError|NetworkError|network connection|fetch failed|HTTP 5\d\d/i;

/** Text from the owner (reply bridge) to an Eitaa customer; returns the Eitaa message id. */
export async function sendEitaaText(app: MonshiApp, chatId: number, text: string, entities?: MessageEntity[]): Promise<number> {
  const s = await loadSession(app);
  if (!s) throw new EitaaError('ایتا وصل نیست (/eitaa)');
  const userId = eitaaUserId(chatId);
  const accessHash = await app.db.getEitaaAccessHash(userId);
  if (!accessHash) throw new EitaaError('اطلاعات تماس این مشتری در ایتا ذخیره نشده؛ این بار از خود اپ ایتا جواب دهید');
  const ents = toEitaaEntities(entities);
  const params = {
    flags: ents.length ? 8 : 0, peer: { _: 'inputPeerUser', user_id: userId, access_hash: accessHash }, message: text, random_id: randomLong(),
    ...(ents.length ? { entities: ents } : {}),
  };
  const send = () => call(app, s, 'messages.sendMessage', params).catch((err) => {
    // a hash saved under another Eitaa login is useless; the customer's next message stores a fresh one
    if (/PEER_ID_INVALID|ACCESS_HASH/i.test(err?.message ?? '')) throw new EitaaError('اطلاعات تماس این مشتری قدیمی است؛ از خود اپ ایتا جواب دهید (با پیام بعدی مشتری درست می‌شود)');
    throw err;
  });
  let r;
  try {
    r = await send();
  } catch (err: any) {
    // Eitaa often takes over 15 s (a few % of calls): one retry, with the same random_id so a first try that did get
    // through is not sent twice (Telegram's dedup; RANDOM_ID_DUPLICATE = it was)
    if (!RETRYABLE.test(err?.message ?? '')) throw err;
    console.warn('⏳ [Eitaa] send retried after:', err?.message);
    try {
      r = await send();
    } catch (err2: any) {
      if (/RANDOM_ID_DUPLICATE/i.test(err2?.message ?? '')) return -Date.now();
      throw err2;
    }
  }
  const id = r.id ?? r.updates?.find((u: any) => u._ === 'updateMessageID')?.id;
  // unknown id: store under a unique negative one so the row can't collide with a real message
  return typeof id === 'number' ? id : -Date.now();
}

/** Preview: the same message sent to the owner's own Eitaa «Saved Messages» (inputPeerSelf). Throws EitaaError. */
export async function sendEitaaToSelf(app: MonshiApp, text: string, entities?: MessageEntity[]): Promise<void> {
  const s = await loadSession(app);
  if (!s) throw new EitaaError('ایتا وصل نیست (/eitaa)');
  const ents = toEitaaEntities(entities);
  await call(app, s, 'messages.sendMessage', {
    flags: ents.length ? 8 : 0, peer: { _: 'inputPeerSelf' }, message: text, random_id: randomLong(),
    ...(ents.length ? { entities: ents } : {}),
  });
}
