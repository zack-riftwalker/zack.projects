import type { Apps } from './apps';
import { deliverOrder, handleOrderPaid, type OrderPaidEvent } from './monshi/handlers/bridge';
import { ORDER_STATUS_CANCELLED, nextOrderStatus } from './monshi/db';
import { getCustomerSummary, type CustomerSummary } from './store/customerSummary';
import { completionText, onOrderCancelledInMonshi, onOrderDelivered, onOrderPaidFailed } from './store/bridgeHandlers';
import { cancelOrder } from './store/suppliers/fulfillmentActions';
import { formatPrice } from './lib/time';
import { ACTIVATION_CONTACT } from './store/labels';
import { afterPayProduct, sendAfterPay, storeFileForUpload } from './store/afterPay';

export type { OrderPaidEvent };

/**
 * store → monshi: called at the end of the confirm handler. Monshi registers the order and sends the
 * «being prepared» message from the support account; if that is impossible (customer never chatted with
 * support, no business connection, send error) the store sends the fallback message itself and tells the admins.
 */
export async function storeOrderPaid(apps: Apps, event: OrderPaidEvent): Promise<void> {
  if (!apps.monshi) {
    // same as the legacy "no BRIDGE_CHANNEL_ID": orders still work, but no support-account messages
    console.warn('⚠️ [Bridge] Event dropped (monshi bot disabled): order_paid');
    return;
  }
  let result: Awaited<ReturnType<typeof handleOrderPaid>>;
  try {
    result = await handleOrderPaid(apps.monshi, event);
  } catch (err: any) {
    console.error('❌ [Bridge] Monshi failed to handle order_paid:', err?.message ?? err);
    result = { ok: false, reason: 'monshi_error' };
  }
  if (!result.ok && apps.store) {
    await onOrderPaidFailed(apps.store, { order_id: event.order_id, reason: result.reason });
  } else if (result.ok && result.sent) {
    await sendAfterPayFromSupport(apps, event.order_id, result.sent);
  }
}

/** The product's after-payment message, from the support account right after «preparing» (the customer replies there). */
async function sendAfterPayFromSupport(apps: Apps, storeOrderId: number, to: { chatId: number; bcid: string }): Promise<void> {
  try {
    const p = await afterPayProduct(apps, storeOrderId);
    if (!p) return;
    const file = p.after_pay_file_id ? await storeFileForUpload(apps, p.after_pay_file_id, p.after_pay_file_type ?? 'document') : null;
    await sendAfterPay(apps.monshi!.api, to.chatId, p, file, { business_connection_id: to.bcid });
  } catch (err: any) {
    console.error('❌ [Bridge] After-payment message failed for order #' + storeOrderId + ':', err?.message ?? err);
  }
}

/** monshi → store: an externally-sourced order was delivered (starts the subscription/warranty clocks). */
export async function monshiOrderDelivered(apps: Apps, storeOrderId: number): Promise<void> {
  if (!apps.store) return;
  await onOrderDelivered(apps.store, storeOrderId);
}

/** The «🎉 سفارش شما تکمیل شد!» text of a store order, with its warranty line; null when the store cancelled it. */
export async function storeCompletionText(apps: Apps, storeOrderId: number): Promise<string | null> {
  const order = apps.store ? await apps.store.db.getOrderById(storeOrderId) : undefined;
  // cancelled in the store meanwhile: the customer already got the cancel message, not a «completed» one
  return order?.status === 'cancelled' ? null : completionText(order);
}

/**
 * «✅ تحویل شد» pressed in the store (open-orders list, stalled alert, fallback notice). A paid order that monshi
 * still has open is delivered there (completion from the support account + checklist); otherwise the store bot
 * tells the customer. false: the order is not waiting for delivery (already delivered/cancelled, or a double tap).
 */
export async function deliverStoreOrder(apps: Apps, orderId: number): Promise<boolean> {
  const store = apps.store!;
  const order = await store.db.getOrderById(orderId);
  // supplier/stock orders are delivered by the engine (their own card)
  if (!order || order.status !== 'confirmed' || order.fulfillment) return false;
  const mo = apps.monshi ? await apps.monshi.db.getOrderByExternalId(orderId) : null;
  if (mo && mo.status !== ORDER_STATUS_CANCELLED) {
    // monshi owns the customer message: a store-bot fallback here could race a concurrent monshi delivery into two messages
    if (nextOrderStatus(mo.status) !== null) return deliverOrder(apps.monshi!, mo);
    return (await store.db.markOrderDelivered(orderId)).changes === 1; // monshi already told the customer; only the store side was left
  }
  if ((await store.db.markOrderDelivered(orderId)).changes === 0) return false;
  try {
    await store.api.sendMessage(order.customer_telegram_id, completionText(await store.db.getOrderById(orderId)));
  } catch (err: any) {
    console.error('❌ [Bridge] Completion message failed for order #' + orderId + ':', err?.message ?? err);
  }
  return true;
}

/** «❌ لغو شد» pressed in the store: cancels the paid order (refund pending), closes monshi's copy silently, tells the customer. */
export async function cancelStoreOrder(apps: Apps, orderId: number, adminId: number): Promise<boolean> {
  const store = apps.store!;
  const order = await store.db.getOrderById(orderId);
  if (!order || order.status !== 'confirmed' || order.fulfillment) return false;
  // monshi's open copy first: if it was just delivered there (a concurrent ✅), the cancel loses and nobody gets two messages
  const mo = apps.monshi ? await apps.monshi.db.getOrderByExternalId(orderId) : null;
  const moOpen = mo && mo.status !== ORDER_STATUS_CANCELLED;
  if (moOpen && !(await apps.monshi!.db.cancelOrder(mo.id))) return false;
  if (!(await cancelOrder(store, order, adminId, null))) {
    if (moOpen) await apps.monshi!.db.transitionOrder(mo.id, ORDER_STATUS_CANCELLED, mo.status); // put monshi's copy back as it was
    return false;
  }
  try {
    await store.api.sendMessage(order.customer_telegram_id,
      '❌ سفارش «' + order.product_name + '» لغو شد.' +
      (order.price > 0 ? '\n\n💸 مبلغ پرداختی شما (' + formatPrice(order.price) + ' تومان) بازگردانده می‌شود. برای پیگیری به ' + ACTIVATION_CONTACT + ' پیام دهید.' : ''));
  } catch (err: any) {
    console.warn('⚠️ [Bridge] cancel message to ' + order.customer_telegram_id + ' failed:', err?.message ?? err);
  }
  return true;
}

/** monshi → store: the owner cancelled an order that came from the store (the store has no «cancelled» status). */
export async function monshiOrderCancelled(apps: Apps, storeOrderId: number): Promise<void> {
  if (!apps.store) return;
  await onOrderCancelledInMonshi(apps.store, storeOrderId);
}

/** monshi → store: what the store knows about a customer (null when the store is off or the lookup fails). */
export async function storeCustomerSummary(apps: Apps, telegramId: number): Promise<CustomerSummary | null> {
  if (!apps.store) return null;
  try {
    return await getCustomerSummary(apps.store, telegramId);
  } catch (err: any) {
    console.warn('⚠️ [Bridge] Customer summary failed:', err?.message ?? err);
    return null;
  }
}
