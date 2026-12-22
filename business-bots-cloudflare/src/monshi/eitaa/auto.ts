/**
 * Eitaa auto-replies (EITAA_MENU_PLAN.md §2.3): menu, price list, product details and «خرید» for a customer message.
 * Only short keyword messages are answered; everything else stays with the owner. Reads the store, never writes to it.
 */
import type { MessageEntity } from 'grammy/types';
import type { MonshiApp } from '../../apps';
import * as rules from '../services/rules';
import { CLOSED_HOURS, CLOSED_TEXT, isClosed } from '../../lib/closure';
import { utcIsoNow } from '../../lib/time';
import { EITAA_BCID } from './client';
import {
  buildMenu, buildPayment, buildPrices, buildProductReply, DEFAULT_GREETING, loadEitaaProducts, matchMessage, menuNumberOf, type Built, type EitaaProduct,
} from './menu';
import { sendEitaaText } from './poll';
import { withAutoFooter } from '../autoLabel';
import { assistantAnswer, hashText, isAssistantOn, MIN_BUDGET, RESERVE } from '../services/assistant';
import { normalizeText } from '../normalize';

export const MAX_AUTO_REPLIES_PER_HOUR = 10;
const HOUR_MS = 3600 * 1000;

/** What one poll needs to answer customers; null = the feature is off (switch, global automation, or no store). */
export interface AutoState { products: EitaaProduct[]; greeting: string; /** assistant runs started in this poll (the poll is serial: it must not stall on one message after another) */ assistantRuns?: number }

/** at most this many assistant runs per poll invocation */
export const MAX_ASSISTANT_RUNS_PER_POLL = 2;

export async function loadAutoState(app: MonshiApp): Promise<AutoState | null> {
  if ((await app.ctx.getSetting('eitaa_auto_enabled')) !== '1') return null;
  if (!(await rules.isAutomationEnabled(app))) return null;
  const products = await loadEitaaProducts(app);
  if (!products) return null;
  return { products, greeting: (await app.ctx.getSetting('eitaa_menu_greeting')) || DEFAULT_GREETING };
}

const ASKED_AGAIN_HOURS = 3 / 60;
const RECEIPT_WINDOW_MS = 24 * HOUR_MS;

/** A photo or file within 24 h of a «خرید X» reply is the payment receipt: the product it pays for, else null. */
export async function receiptProduct(app: MonshiApp, state: AutoState | null, chatId: number, type: string): Promise<EitaaProduct | null> {
  if (!state || (type !== 'photo' && type !== 'document')) return null;
  const since = utcIsoNow(new Date(app.apps.now().getTime() - RECEIPT_WINDOW_MS));
  const key = await app.db.getRecentReplyKey(chatId, 'eitaa_buy_', since);
  const id = key ? Number(key.slice('eitaa_buy_'.length)) : NaN;
  return state.products.find((p) => p.id === id) ?? null;
}

interface Planned { key: string; label: string; built: Built; cooldownHours?: number }

const plain = (text: string): Built => ({ text, entities: [] as MessageEntity[] });
const cleanName = (n: string) => n.replace(/^[‏‎]+/, '');

/** The reply a recognised keyword calls for (menu, prices, product details, «خرید»); null = not a keyword. */
async function keywordReply(app: MonshiApp, state: AutoState, text: string): Promise<Planned | null> {
  const m = matchMessage(text, state.products);
  if (m?.kind === 'menu') return { key: 'eitaa_menu', label: 'منو', built: buildMenu(state.greeting, state.products) };
  if (m?.kind === 'prices') return { key: 'eitaa_prices', label: 'قیمت‌ها', built: buildPrices(state.products) };
  if (m?.kind === 'product') return { key: 'eitaa_p_' + m.product.id, label: cleanName(m.product.name), built: buildProductReply(m.product, menuNumberOf(state.products, m.product)) };
  if (m?.kind === 'buy') {
    const name = cleanName(m.product.name);
    const card = m.product.is_available === 0 ? undefined : await app.apps.store?.db.getStoreSettings();
    return {
      key: 'eitaa_buy_' + m.product.id, label: name,
      built: m.product.is_available === 0
        ? plain('⛔️ «' + name + '» فعلاً ناموجود است؛ به‌زودی پیام می‌دهم.')
        : card ? buildPayment(m.product, card)
        : plain('✅ درخواست خرید «' + name + '» ثبت شد؛ به‌زودی پیام می‌دهم.'),
    };
  }
  return null;
}

/**
 * Stores the reply BEFORE the send (under a placeholder id): if this poll dies right after sending (a deploy) or another
 * poll sees the echo first, the echo matches this text and is not taken for the owner typing (which pauses the chat).
 * Then sends it and sets the real id. Throws when the send fails (the stored row is removed first).
 */
async function sendStored(app: MonshiApp, chatId: number, built: Built): Promise<void> {
  built = withAutoFooter(built.text, built.entities); // stored and sent with the «🤖 پاسخ خودکار ربات» label
  const rowId = await app.db.saveMessage(chatId, -Date.now() - Math.floor(Math.random() * 1000), 'out', 'text', built.text, EITAA_BCID).catch((err: any) => {
    console.warn('Could not store the Eitaa auto-reply', err?.message ?? err);
    return 0;
  });
  let id: number;
  try {
    id = await sendEitaaText(app, chatId, built.text, built.entities);
  } catch (err) {
    if (rowId) await app.db.deleteMessageRow(rowId).catch(() => {});
    throw err;
  }
  // the real id; fails harmlessly when the echo was already stored under it
  if (rowId && id > 0) await app.db.setMessageId(rowId, id).catch(() => {});
}

/** Shop closed: only the notice, once per chat for the whole closure (no menu, keyword, «خرید» or assistant). Paused / stopped chats stay silent. */
async function closedReply(app: MonshiApp, chatId: number, customer: Parameters<typeof rules.isChatPaused>[0]): Promise<null> {
  if (rules.isChatPaused(customer, app.apps.now())) return null;
  const claim = await rules.claimAutoReply(app, chatId, 'closed', CLOSED_HOURS);
  if (!claim) return null;
  try {
    await sendStored(app, chatId, plain(CLOSED_TEXT));
  } catch (err: any) {
    console.error('❌ [Eitaa] closure notice failed:', err?.message ?? err);
    await claim.release();
  }
  return null;
}

/**
 * Sends whatever the customer's message calls for. Returns the reason line for the owner's notification, or null when
 * the usual «پیام جدید» applies. Never throws: a failure is logged and the notification still goes out.
 * A chat paused because the owner stepped in still gets keyword replies (the customer asked on purpose), but nothing
 * else: no 24 h menu. A chat the owner stopped with the «💤» button gets nothing at all.
 */
export async function autoReply(
  app: MonshiApp, state: AutoState | null,
  msg: { chatId: number; text: string | null; type: string; isNew: boolean; customer: Parameters<typeof rules.isChatPaused>[0]; messageId?: number; reserve?: number },
): Promise<string | null> {
  let reason: string | null = null;
  try {
    if (state && isClosed(app.apps.now())) return await closedReply(app, msg.chatId, msg.customer);
    if (!state || msg.type !== 'text' || !msg.text) return null;
    if (rules.isSensitive(msg.text, msg.type)) return null;
    const paused = rules.isChatPaused(msg.customer, app.apps.now());
    // the owner's explicit «stop the bot for this chat» stops keyword replies too; only the automatic pause is bypassed
    if (paused && (await rules.isChatStopped(app, msg.chatId))) return null;

    const plan: Planned[] = [];
    // every chat gets the menu with its first message, then again only after 24 h of quiet (owner's request)
    if (!paused) plan.push({ key: 'eitaa_menu_auto', label: 'منو', built: buildMenu(state.greeting, state.products), cooldownHours: 24 });
    const kw = await keywordReply(app, state, msg.text);
    if (kw) plan.push(kw);
    if (kw?.key.startsWith('eitaa_buy_')) reason = '🛒 خرید از ایتا: ' + kw.label;
    if (!plan.length) return reason;
    // a keyword typed on purpose is answered again after a few minutes (not the 1 h FAQ cooldown); the hourly cap still holds
    for (const item of plan) item.cooldownHours ??= ASKED_AGAIN_HOURS;

    // at most MAX_AUTO_REPLIES_PER_HOUR auto-replies per chat per rolling hour
    const since = utcIsoNow(new Date(app.apps.now().getTime() - HOUR_MS));
    let room = MAX_AUTO_REPLIES_PER_HOUR - (await app.db.countOutSince(msg.chatId, since));
    const sent: string[] = [];
    let sendFailed = false;
    for (const item of plan) {
      if (room <= 0) break;
      if (item.key === 'eitaa_menu' && sent.includes('منو')) continue; // the 24 h menu just went out
      const claim = await rules.claimAutoReply(app, msg.chatId, item.key, item.cooldownHours);
      if (!claim) continue; // the same reply went out within the cooldown
      try {
        await sendStored(app, msg.chatId, item.built);
      } catch (err: any) {
        console.error('❌ [Eitaa] auto-reply ' + item.key + ' failed:', err?.message ?? err);
        await claim.release();
        sendFailed = true;
        break;
      }
      room--;
      sent.push(item.label);
    }
    // nothing like a keyword matched, the chat is not paused: the grounded assistant may answer (off by default: /assistant on)
    if (!kw && !paused && !sendFailed && room > 0 && (await tryAssistantEitaa(app, state, msg))) sent.push('دستیار هوشمند');
    return reason ?? (sent.length ? '🤖 جواب خودکار رفت: ' + sent.join('، ') : null);
  } catch (err: any) {
    console.error('❌ [Eitaa] auto-reply failed:', err?.message ?? err);
    return reason;
  }
}

/**
 * The owner typed a keyword («2», «منو», «قیمت», «خرید 2» …) in a customer's chat in the Eitaa app: the bot answers it
 * there, as if the customer had asked. An explicit command, so no cooldown and no hourly cap; the caller runs this once
 * per owner message (its row in `messages` is the dedupe). The reply is logged in reply_log like a customer-triggered
 * one, so a receipt photo after an owner «خرید 2» is still recognised.
 * true = it was a keyword (handled, even if the send failed); false = an ordinary owner message.
 */
export async function ownerCommand(app: MonshiApp, state: AutoState | null, chatId: number, text: string | null): Promise<boolean> {
  if (!state || !text) return false;
  try {
    const kw = await keywordReply(app, state, text);
    if (!kw) return false;
    try {
      await sendStored(app, chatId, kw.built);
    } catch (err: any) {
      console.error('❌ [Eitaa] owner keyword ' + kw.key + ' failed:', err?.message ?? err);
      return true;
    }
    // far-future cutoff: always (re)records sent_at, never blocks
    await app.db.claimAutoReply(chatId, kw.key, '9999-12-31T00:00:00.000Z').catch(() => false);
    return true;
  } catch (err: any) {
    console.error('❌ [Eitaa] owner keyword failed:', err?.message ?? err);
    return false;
  }
}

/**
 * The grounded assistant for an Eitaa customer — the same steps as Telegram's tryAssistant: assistant on, enough budget,
 * claim the answer (same question within the cooldown = not answered twice, released on handoff or a failed send), run,
 * send through sendStored (so the label is applied), mark answered. Chat ids can't collide with Telegram's: Eitaa chats
 * are stored as -userId (eitaaChatId), Telegram ones are positive, so the per-chat tool and counters never cross.
 * Budget: what the rest of this message (the owner's notification: topics worst case 4 per staff account, the cursor write)
 * and of the cron tick (`reserve`) still need is kept free; too little left → silently the old behaviour.
 * true = the customer got the answer.
 */
async function tryAssistantEitaa(
  app: MonshiApp, state: AutoState,
  msg: { chatId: number; text: string | null; messageId?: number; reserve?: number },
): Promise<boolean> {
  const text = msg.text;
  if (!text || (state.assistantRuns ?? 0) >= MAX_ASSISTANT_RUNS_PER_POLL || !(await isAssistantOn(app))) return false;
  const reserve = Math.max(RESERVE, (msg.reserve ?? 0) + app.cfg.allNotifyIds.length * 4 + 4);
  if (app.apps.budget.remaining() < reserve + (MIN_BUDGET - RESERVE)) return false;
  const startedAt = Date.now();
  const claim = await rules.claimAutoReply(app, msg.chatId, 'assistant:' + hashText(normalizeText(text).toLowerCase()));
  if (!claim) return false; // answered a moment ago: the owner's notification still goes out
  state.assistantRuns = (state.assistantRuns ?? 0) + 1;
  let sent = false;
  try {
    sent = await assistantAnswer(app, text, msg.chatId, async (answer) => {
      try {
        await sendStored(app, msg.chatId, plain(answer));
        return true;
      } catch (err: any) {
        console.error('❌ [Eitaa] assistant answer failed to send:', err?.message ?? err);
        return false;
      }
    }, startedAt, reserve);
  } catch (err: any) {
    console.error('❌ [Eitaa] assistant failed:', err?.message ?? err);
  }
  if (!sent) {
    await claim.release().catch(() => {});
    return false;
  }
  if (msg.messageId) await app.db.markMessageAnswered(msg.chatId, msg.messageId, 'assistant').catch(() => {});
  return true;
}
