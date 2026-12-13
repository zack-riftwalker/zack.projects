import type { Bot } from 'grammy';
import type { StoreApp } from '../apps';
import { Markup } from '../lib/markup';
import { escapeMarkdown } from './utils';
import { isAdminId } from './config';
import type { StoreContext } from './types';
import { afterPayProduct, sendAfterPay } from './afterPay';
import type { Order } from './db';
import { formatJalaliLong, warrantyLengthText } from '../lib/time';
import { warrantyTag } from './warranty';

// Customer-facing texts. The preparing text mirrors the one monshi sends from
// the support account — used here only as the fallback when monshi could not
// reach the customer (no support chat exists).
export const PREPARING_TEXT =
  '📦 رسید شما توسط ادمین دریافت شد ✅\n\n' +
  '⏳ اکانت شما در حال آماده‌سازی است و حداکثر تا ۲۴ ساعت آینده تحویل داده می‌شود.\n\n' +
  'ممنون از صبوری شما 🙏';

export const COMPLETION_TEXT =
  '🎉 سفارش شما تکمیل شد!\n\n' +
  '✅ لطفاً مراحل فعال‌سازی را طی کنید.\n' +
  '📣 کانال ما: @mai_academia';

/** COMPLETION_TEXT with the order's warranty under the title (computed at delivery, Tehran time). */
export function completionText(order: Pick<Order, 'warranty_days' | 'warranty_expires_at'> | undefined): string {
  if (!order?.warranty_days || !order.warranty_expires_at) return COMPLETION_TEXT;
  const line = '🛡 گارانتی: ' + warrantyLengthText(order.warranty_days) + ' — معتبر تا ' + formatJalaliLong(order.warranty_expires_at);
  return COMPLETION_TEXT.replace('\n\n', '\n\n' + line + '\n\n');
}

/** Monshi's "order delivered" signal: flips the order to delivered and starts the clocks. */
export async function onOrderDelivered(app: StoreApp, orderIdRaw: unknown): Promise<void> {
  const orderId = parseInt(String(orderIdRaw), 10);
  if (!orderId) return;

  const result = await app.db.markOrderDelivered(orderId);
  if (result.changes === 0) {
    console.warn('⚠️ [Bridge] order_delivered for order #' + orderId + ' ignored (not found or not in confirmed state).');
    return;
  }
  console.log('📦 [Bridge] Order #' + orderId + ' marked delivered via monshi.');
}

/**
 * The support owner cancelled this order in monshi. The store keeps it «confirmed» (paid), so its admins are told
 * to follow up (e.g. refund) and the 20 h stalled alert is switched off for it.
 */
export async function onOrderCancelledInMonshi(app: StoreApp, orderIdRaw: unknown): Promise<void> {
  const orderId = parseInt(String(orderIdRaw), 10);
  const order = orderId ? await app.db.getOrderById(orderId) : undefined;
  if (!order || order.status !== 'confirmed') return;
  await app.db.setStalledAlertSent(orderId);
  const msg =
    '⚠️ سفارش #' + orderId + ' («' + order.product_name + '») در ربات منشی لغو شد.\n' +
    '👤 مشتری: ' + order.customer_telegram_id + '\n\n' +
    'این سفارش پرداخت شده و در فروشگاه هنوز «تایید شده» است — در صورت نیاز، بازپرداخت/پیگیری را دستی انجام دهید.';
  for (const adminId of app.cfg.adminIds) {
    try {
      await app.api.sendMessage(adminId, msg);
    } catch (err: any) {
      console.warn('⚠️ [Bridge] Failed to notify admin ' + adminId + ' about cancelled order #' + orderId + ':', err.message);
    }
  }
}

/**
 * Monshi could not message the customer (usually: never chatted with the
 * support account). Fallback: the store bot sends the preparing text itself,
 * and admins get a notice with a manual "delivered" button.
 */
export async function onOrderPaidFailed(app: StoreApp, event: { order_id: unknown; reason?: string }): Promise<void> {
  const orderId = parseInt(String(event.order_id), 10);
  const order = orderId ? await app.db.getOrderById(orderId) : undefined;
  if (!order) {
    console.warn('⚠️ [Bridge] order_paid_failed for unknown order:', event.order_id);
    return;
  }
  // Dedup: a repeat, or an event arriving after the order was already delivered, must not message anyone again.
  if (order.status !== 'confirmed' || order.paid_failed_handled) {
    console.warn(
      '⚠️ [Bridge] order_paid_failed for order #' + orderId + ' skipped (' +
      (order.paid_failed_handled ? 'already handled' : 'status ' + order.status) + ').',
    );
    return;
  }
  // Flag BEFORE sending: a crash mid-send then errs on "no duplicate spam".
  await app.db.setPaidFailedHandled(orderId);

  try {
    await app.api.sendMessage(order.customer_telegram_id, PREPARING_TEXT);
    const p = await afterPayProduct(app.apps, orderId);
    if (p) await sendAfterPay(app.api, order.customer_telegram_id, p, p.after_pay_file_id ?? null);
  } catch (err: any) {
    console.error('❌ [Bridge] Fallback preparing/after-payment message failed for order #' + orderId + ':', err.message);
  }

  const adminMsg =
    '⚠️ *پیام آماده‌سازی سفارش #' + orderId + ' از طریق حساب پشتیبانی ارسال نشد.*\n' +
    '(احتمالاً مشتری هنوز با پشتیبانی چت نکرده است — دلیل: ' + escapeMarkdown(event.reason || 'نامشخص') + ')\n\n' +
    '📦 محصول: ' + escapeMarkdown(order.product_name) + (order.warranty_option_days ? ' · ' + warrantyTag(order.warranty_option_days) : '') + '\n' +
    '👤 مشتری: ' + order.customer_telegram_id + '\n\n' +
    '✅ پیام آماده‌سازی از طریق خود ربات فروشگاه برای مشتری ارسال شد.\n' +
    'بعد از تحویل اکانت، با دکمه زیر سفارش را «تحویل شده» کنید:';

  const deliverKb = Markup.inlineKeyboard([[
    Markup.button.callback('✅ تحویل شد', 'order_deliver_' + orderId),
  ]]);

  for (const adminId of app.cfg.adminIds) {
    try {
      await app.api.sendMessage(adminId, adminMsg, { parse_mode: 'Markdown', ...deliverKb });
    } catch (err: any) {
      console.warn('⚠️ [Bridge] Failed to notify admin ' + adminId + ':', err.message);
    }
  }

  console.log('⚠️ [Bridge] order_paid_failed handled for order #' + orderId + ' (reason: ' + (event.reason || 'unknown') + ') — fallback message + admin notice sent.');
}

/** Manual delivery marking — only reachable from the order_paid_failed admin notice above. */
export function registerBridgeHandler(bot: Bot<StoreContext>) {
  bot.callbackQuery(/^order_deliver_(\d+)$/, async (ctx) => {
    if (!isAdminId(ctx.app.cfg, ctx.from?.id)) return ctx.answerCallbackQuery('⛔️ دسترسی ندارید.');

    const orderId = parseInt(ctx.match![1], 10);
    const result = await ctx.app.db.markOrderDelivered(orderId);

    if (result.changes === 0) {
      const current = await ctx.app.db.getOrderById(orderId);
      await ctx.answerCallbackQuery(current?.status === 'delivered' ? 'ℹ️ قبلاً تحویل شده.' : '❌ سفارش قابل تحویل نیست.');
      return;
    }

    const order = await ctx.app.db.getOrderById(orderId);
    try {
      await ctx.api.sendMessage(order!.customer_telegram_id, completionText(order));
    } catch (err: any) {
      console.error('❌ [Bridge] Completion message failed for order #' + orderId + ':', err.message);
    }

    await ctx.answerCallbackQuery('✅ تحویل ثبت شد.');
    await ctx.editMessageText(
      ((ctx.callbackQuery.message as any)?.text || '') + '\n\n✅ تحویل شد و به مشتری اطلاع داده شد.',
    ).catch(() => {});
    console.log('📦 [Bridge] Order #' + orderId + ' marked delivered manually by admin ' + ctx.from!.id + '.');
  });
}
