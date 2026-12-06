import type { Apps } from './apps';
import { handleOrderPaid, type OrderPaidEvent } from './monshi/handlers/bridge';
import { getCustomerSummary, type CustomerSummary } from './store/customerSummary';
import { onOrderCancelledInMonshi, onOrderDelivered, onOrderPaidFailed } from './store/bridgeHandlers';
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
