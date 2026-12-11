import type { Message } from 'grammy/types';
import { utcIsoNow } from '../../lib/time';
import type { MonshiApp } from '../../apps';
import type { CustomerRow } from '../db';
import { normalizeText } from '../normalize';

// A message containing any of these never gets an automatic reply and is handed to the owner.
// General money words («پول»/«مبلغ») are intentionally absent — they swallowed price questions.
export const SENSITIVE_KEYWORDS = [
  'رسید', 'فیش', 'واریز', 'پرداخت کردم', 'پرداختم', 'کارت به کارت',
  'کسر شد', 'برنگشت', 'بازپرداخت', 'برگشت وجه',
  'رمز', 'پسورد', 'password', 'کد ورود', 'کد تایید', 'کد تأیید',
  'شکایت', 'کلاهبردار', 'گزارش میدم', 'گزارش می دم',
  'هک', 'دسترسی ندارم', 'قطع شد', 'کار نمیکنه', 'کار نمی کنه',
];
const NORMALIZED_KEYWORDS = SENSITIVE_KEYWORDS.map((kw) => normalizeText(kw).toLowerCase());

export const MEDIA_TYPES = new Set(['photo', 'voice', 'video', 'document', 'audio', 'video_note', 'sticker']);

export function detectMessageType(msg: Message): string {
  const m = msg as any;
  if (m.text) return 'text';
  if (m.photo) return 'photo';
  if (m.voice) return 'voice';
  if (m.video) return 'video';
  if (m.document) return 'document';
  if (m.audio) return 'audio';
  if (m.video_note) return 'video_note';
  if (m.sticker) return 'sticker';
  if (m.contact) return 'contact';
  if (m.location) return 'location';
  return 'other';
}

/** Media or sensitive text → bot stays silent and notifies the owner. */
export function isSensitive(text: string | null | undefined, messageType: string): boolean {
  if (MEDIA_TYPES.has(messageType)) return true;
  if (!text) return false;
  const normalized = normalizeText(text).toLowerCase();
  return NORMALIZED_KEYWORDS.some((kw) => normalized.includes(kw));
}

export async function isAutomationEnabled(app: MonshiApp): Promise<boolean> {
  return (await app.ctx.getSetting('automation_enabled')) === '1';
}

export function isChatPaused(customer: CustomerRow | null | undefined, now: Date = new Date()): boolean {
  if (!customer || !customer.automation_paused_until) return false;
  return now.getTime() < Date.parse(customer.automation_paused_until);
}

/** Temporary pause of auto-replies after the owner steps in manually. Returns the pause end (ISO). */
export async function pauseChat(app: MonshiApp, chatId: number): Promise<string> {
  const hours = parseInt((await app.ctx.getSetting('manual_pause_hours')) || '4', 10);
  const until = utcIsoNow(new Date(app.apps.now().getTime() + hours * 3600 * 1000));
  await app.db.setChatPause(chatId, until);
  return until;
}

/**
 * The owner's explicit «💤 stop the bot for this chat» button. Same pause as above, plus an app_state marker so the
 * Eitaa keyword bypass (EITAA_MENU_PLAN.md §2.4) does not apply: an explicit stop stops keyword replies too.
 * The marker keeps its own end, so the owner typing afterwards (which re-pauses) does not turn it into a soft pause.
 */
const stopKey = (chatId: number) => 'chat_stop:' + chatId;

export async function stopChat(app: MonshiApp, chatId: number): Promise<void> {
  await app.ctx.setState(stopKey(chatId), await pauseChat(app, chatId));
}

/** Ends both the pause and an explicit stop (the resume buttons / /resume_chat). */
export async function resumeChat(app: MonshiApp, chatId: number): Promise<void> {
  await app.db.setChatPause(chatId, null);
  if (await app.ctx.getState(stopKey(chatId))) await app.ctx.deleteState(stopKey(chatId));
}

/** Is an explicit stop in force? An expired marker is removed. */
export async function isChatStopped(app: MonshiApp, chatId: number): Promise<boolean> {
  const until = await app.ctx.getState(stopKey(chatId));
  if (!until) return false;
  if (app.apps.now().getTime() < Date.parse(until)) return true;
  await app.ctx.deleteState(stopKey(chatId)).catch(() => {});
  return false;
}

/** Has the same auto-reply gone to this chat within the cooldown (default 1 h)? */
export async function autoReplyRecentlySent(app: MonshiApp, chatId: number, replyKey: string): Promise<boolean> {
  const sentAt = await app.db.getAutoReplySentAt(chatId, replyKey);
  if (!sentAt) return false;
  const cooldown = parseFloat((await app.ctx.getSetting('faq_repeat_cooldown_hours')) || '1');
  return app.apps.now().getTime() - Date.parse(sentAt) < cooldown * 3600 * 1000;
}

/**
 * Claims the right to send this auto-reply (same cooldown as autoReplyRecentlySent, but race-free).
 * null = it went out recently, stay quiet; otherwise send it and call `release` if the send fails.
 */
export async function claimAutoReply(app: MonshiApp, chatId: number, replyKey: string, cooldownHours?: number): Promise<{ release: () => Promise<void> } | null> {
  const previous = await app.db.getAutoReplySentAt(chatId, replyKey);
  const cooldown = cooldownHours ?? parseFloat((await app.ctx.getSetting('faq_repeat_cooldown_hours')) || '1');
  const cutoff = utcIsoNow(new Date(app.apps.now().getTime() - cooldown * 3600 * 1000));
  if (!(await app.db.claimAutoReply(chatId, replyKey, cutoff))) return null;
  return { release: () => app.db.restoreAutoReply(chatId, replyKey, previous) };
}

/** ISO cutoff before which a previous "received" ack no longer counts (now − ack cooldown). */
export async function ackCutoffIso(app: MonshiApp): Promise<string> {
  const cooldown = parseFloat((await app.ctx.getSetting('ack_cooldown_hours')) || '8');
  return utcIsoNow(new Date(app.apps.now().getTime() - cooldown * 3600 * 1000));
}

const toLatinDigits = (s: string) =>
  s.replace(/[۰-۹]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x06f0 + 0x30))
    .replace(/[٠-٩]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x0660 + 0x30));

/**
 * Is this (owner-written) reply too personal to suggest as a public FAQ answer? Sensitive words, long digit runs
 * (cards, phones, codes), e-mail addresses, «user: / pass:» lines and very short replies all count.
 */
export function looksPrivate(text: string): boolean {
  const t = text.trim();
  if (t.length < 5) return true;
  if (isSensitive(t, 'text')) return true;
  // digits split by spaces/dashes («6037 9972 …») still count as one run
  const digits = toLatinDigits(t).replace(/(?<=\d)[\s\-.](?=\d)/g, '');
  if (/\d{6,}/.test(digits)) return true;
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(t)) return true;
  return /(user(name)?|pass(word)?|login)\s*[:：]/i.test(t);
}
