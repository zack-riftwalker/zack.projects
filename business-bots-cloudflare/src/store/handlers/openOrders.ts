/** «📦 سفارش‌های در حال انجام» (panel button and /orders): paid orders waiting for delivery, with deliver/cancel buttons. */
import type { Bot } from 'grammy';
import type { StoreApp } from '../../apps';
import { cancelStoreOrder, deliverStoreOrder } from '../../bridge';
import { Markup, type InlineButton } from '../../lib/markup';
import { formatPrice, parseLocalDateTime } from '../../lib/time';
import { OPEN_ORDERS_LABEL } from '../labels';
import type { StoreContext } from '../types';
import { escapeHtml } from '../utils';
import { warrantyTag } from '../warranty';

const MAX_SHOWN = 15;
const MAX_CHARS = 3800; // one message holds ≤ 4096 characters
const clip = (s: string, n = 40) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

type OrderLike = { id: number; product_name: string; customer_telegram_id: number; customer_username?: string | null; decided_at: string | null; warranty_option_days?: number | null };

/** One order (HTML): number, product, customer name/@username/numeric id, hours since payment. Also used by the stalled alert. */
export function openOrderHtml(o: OrderLike, name: string | null | undefined, nowMs: number): string {
  const paid = o.decided_at ? parseLocalDateTime(o.decided_at) : null;
  const user = o.customer_username ? ' (@' + escapeHtml(o.customer_username) + ')' : '';
  return '<b>#' + o.id + '</b> — ' + escapeHtml(clip(o.product_name, 60)) + (o.warranty_option_days ? ' · ' + warrantyTag(o.warranty_option_days) : '') + '\n' +
    '👤 <a href="tg://user?id=' + o.customer_telegram_id + '">' + escapeHtml(clip(name || 'مشتری')) + '</a>' + user +
    ' — <code>' + o.customer_telegram_id + '</code>' +
    (paid != null ? '\n⏱ ' + Math.max(0, Math.floor((nowMs - paid) / 3600000)) + ' ساعت از پرداخت' : '');
}

export const orderActionRow = (id: number): InlineButton[] => [
  Markup.button.callback('✅ تحویل شد', 'oo_dlv_' + id, 'success'),
  Markup.button.callback('❌ لغو شد', 'oo_cx_' + id, 'danger'),
];

async function listView(app: StoreApp) {
  const rows = await app.db.getOpenOrders();
  const refresh = [Markup.button.callback('🔄 به‌روزرسانی', 'oo_list')];
  if (!rows.length) return { html: '<b>' + OPEN_ORDERS_LABEL + '</b>\n\n✅ سفارش در انتظار تحویل نداریم.', kb: [refresh] };
  const now = app.apps.now().getTime();
  const shown: typeof rows = [];
  const parts: string[] = [];
  let size = 200;
  for (const o of rows.slice(0, MAX_SHOWN)) {
    const part = openOrderHtml(o, o.display_name, now);
    if (size + part.length > MAX_CHARS) break;
    size += part.length + 2;
    shown.push(o);
    parts.push(part);
  }
  const kb: InlineButton[][] = [];
  for (const o of shown) {
    // supplier/stock orders are delivered by the engine: their own card, not these buttons
    kb.push([Markup.button.callback('#' + o.id + ' ⬇️', 'oo_noop'), ...(o.fulfillment
      ? [Markup.button.callback('🔎 کارت سفارش', 'fo_open_' + o.id)]
      : orderActionRow(o.id))]);
  }
  kb.push(refresh);
  const html = '<b>' + OPEN_ORDERS_LABEL + '</b> (' + rows.length + ')\n\n' +
    parts.join('\n\n') +
    (rows.length > shown.length ? '\n\n… و ' + (rows.length - shown.length) + ' سفارش دیگر (بعد از تحویل این‌ها نمایش داده می‌شوند)' : '');
  return { html, kb };
}

const isList = (ctx: StoreContext) => ((ctx.callbackQuery?.message as any)?.text ?? '').startsWith(OPEN_ORDERS_LABEL);

async function showList(ctx: StoreContext, edit: boolean) {
  const v = await listView(ctx.app);
  const opts = { parse_mode: 'HTML' as const, ...Markup.inlineKeyboard(v.kb) };
  if (edit) await ctx.editMessageText(v.html, opts).catch(() => {});
  else await ctx.reply(v.html, opts);
}

/** After an action: the list is redrawn; any other message (the stalled alert) gets a status line and loses its buttons. */
async function afterAction(ctx: StoreContext, status: string) {
  if (isList(ctx)) return showList(ctx, true);
  const msg = ctx.callbackQuery?.message as any;
  // keep the alert's bold title and customer link: only text is appended, so its entities stay valid
  await ctx.editMessageText((msg?.text ?? '') + '\n\n' + status, { entities: msg?.entities }).catch(() => {});
}

export function registerOpenOrders(bot: Bot<StoreContext>, isAdmin: (id: number | undefined) => boolean) {
  bot.hears(OPEN_ORDERS_LABEL, async (ctx, next) => (isAdmin(ctx.from?.id) ? showList(ctx, false) : next()));
  bot.command('orders', async (ctx, next) => (isAdmin(ctx.from?.id) ? showList(ctx, false) : next()));

  bot.callbackQuery(/^oo_/, async (ctx, next) => {
    if (isAdmin(ctx.from?.id)) return next();
    await ctx.answerCallbackQuery('⛔️ دسترسی ندارید.');
  });
  bot.callbackQuery('oo_noop', (ctx) => ctx.answerCallbackQuery());
  bot.callbackQuery('oo_list', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showList(ctx, true);
  });

  bot.callbackQuery(/^oo_dlv_(\d+)$/, async (ctx) => {
    const id = parseInt(ctx.match![1], 10);
    const ok = await deliverStoreOrder(ctx.app.apps, id);
    await ctx.answerCallbackQuery({ text: ok ? '✅ سفارش #' + id + ' تحویل شد و به مشتری اطلاع داده شد.' : 'ℹ️ سفارش #' + id + ' دیگر در انتظار تحویل نیست.', show_alert: !ok });
    await afterAction(ctx, ok ? '✅ تحویل شد.' : 'ℹ️ این سفارش دیگر در انتظار تحویل نیست.');
  });

  // cancelling messages the customer, so it asks once more
  bot.callbackQuery(/^oo_cx_(\d+)$/, async (ctx) => {
    const id = parseInt(ctx.match![1], 10);
    await ctx.answerCallbackQuery({ text: 'لغو سفارش #' + id + '؟ به مشتری پیام لغو و بازگشت وجه می‌رود.', show_alert: true });
    const back = isList(ctx) ? 'oo_list' : 'oo_back_' + id;
    await ctx.editMessageReplyMarkup(Markup.inlineKeyboard([[
      Markup.button.callback('✅ بله، سفارش #' + id + ' لغو شود', 'oo_cxok_' + id, 'danger'),
      Markup.button.callback('🔙 نه', back),
    ]])).catch(() => {});
  });
  bot.callbackQuery(/^oo_back_(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup(Markup.inlineKeyboard([orderActionRow(parseInt(ctx.match![1], 10))])).catch(() => {});
  });
  bot.callbackQuery(/^oo_cxok_(\d+)$/, async (ctx) => {
    const id = parseInt(ctx.match![1], 10);
    const ok = await cancelStoreOrder(ctx.app.apps, id, ctx.from.id);
    await ctx.answerCallbackQuery({ text: ok ? '❌ سفارش #' + id + ' لغو شد و به مشتری اطلاع داده شد.' : 'ℹ️ سفارش #' + id + ' دیگر قابل لغو نیست.', show_alert: !ok });
    await afterAction(ctx, ok ? '❌ لغو شد.' : 'ℹ️ این سفارش دیگر قابل لغو نیست.');
    const order = ok ? await ctx.app.db.getOrderById(id) : undefined;
    if (order && order.price > 0) {
      // same follow-up as the order card's cancel: the refund is marked done here (refund_status leaves «pending»)
      await ctx.reply('💸 سفارش #' + id + ' لغو شد؛ بعد از بازگرداندن ' + formatPrice(order.price) + ' تومان به مشتری، این دکمه را بزنید:',
        Markup.inlineKeyboard([[Markup.button.callback('✅ بازپرداخت انجام شد', 'fo_refund_' + id)]]));
    }
  });
}
