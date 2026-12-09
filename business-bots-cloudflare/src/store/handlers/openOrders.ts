/** «📦 سفارش‌های در حال انجام» (panel button and /orders): paid orders waiting for delivery, with deliver/cancel buttons. */
import type { Bot } from 'grammy';
import type { StoreApp } from '../../apps';
import { cancelStoreOrder, deliverStoreOrder } from '../../bridge';
import { Markup, type InlineButton } from '../../lib/markup';
import { parseLocalDateTime } from '../../lib/time';
import { OPEN_ORDERS_LABEL } from '../labels';
import type { StoreContext } from '../types';
import { escapeHtml } from '../utils';

const MAX_SHOWN = 15; // one message holds ≤ 4096 characters

type OrderLike = { id: number; product_name: string; customer_telegram_id: number; customer_username?: string | null; decided_at: string | null };

/** One order (HTML): number, product, customer name/@username/numeric id, hours since payment. Also used by the stalled alert. */
export function openOrderHtml(o: OrderLike, name: string | null | undefined, nowMs: number): string {
  const paid = o.decided_at ? parseLocalDateTime(o.decided_at) : null;
  const user = o.customer_username ? ' (@' + escapeHtml(o.customer_username) + ')' : '';
  return '<b>#' + o.id + '</b> — ' + escapeHtml(o.product_name) + '\n' +
    '👤 <a href="tg://user?id=' + o.customer_telegram_id + '">' + escapeHtml(name || 'مشتری') + '</a>' + user +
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
  const shown = rows.slice(0, MAX_SHOWN);
  const kb: InlineButton[][] = [];
  for (const o of shown) {
    // supplier/stock orders are delivered by the engine: their own card, not these buttons
    kb.push([Markup.button.callback('#' + o.id + ' ⬇️', 'oo_noop'), ...(o.fulfillment
      ? [Markup.button.callback('🔎 کارت سفارش', 'fo_open_' + o.id)]
      : orderActionRow(o.id))]);
  }
  kb.push(refresh);
  const html = '<b>' + OPEN_ORDERS_LABEL + '</b> (' + rows.length + ')\n\n' +
    shown.map((o) => openOrderHtml(o, o.display_name, now)).join('\n\n') +
    (rows.length > MAX_SHOWN ? '\n\n… و ' + (rows.length - MAX_SHOWN) + ' سفارش دیگر (بعد از تحویل این‌ها نمایش داده می‌شوند)' : '');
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
  const text = (ctx.callbackQuery?.message as any)?.text ?? '';
  await ctx.editMessageText(text + '\n\n' + status).catch(() => {});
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
    await afterAction(ctx, ok ? '❌ لغو شد (بازپرداخت را دستی انجام دهید).' : 'ℹ️ این سفارش دیگر قابل لغو نیست.');
  });
}
