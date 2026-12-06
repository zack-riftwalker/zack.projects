import { InputFile, type Api } from 'grammy';
import type { Apps } from '../apps';
import type { CustomerProduct } from './db';

/** True when the product has a message to send after its receipt is approved. */
export const hasAfterPay = (p: CustomerProduct | undefined): p is CustomerProduct => !!(p?.after_pay_text || p?.after_pay_file_id);

/**
 * Sends the product's after-payment message: a photo/PDF with the text as caption, or the text alone.
 * `file` is the store's file_id, or the file re-uploaded for another bot; null (download failed) sends the text alone.
 */
export async function sendAfterPay(api: Api, chatId: number, p: CustomerProduct, file: string | InputFile | null, extra: Record<string, unknown> = {}) {
  const text = p.after_pay_text || undefined;
  const ents = p.after_pay_entities?.length ? p.after_pay_entities : undefined;
  if (file && p.after_pay_file_type === 'photo') return api.sendPhoto(chatId, file, { ...extra, caption: text, caption_entities: ents });
  if (file && p.after_pay_file_type === 'document') return api.sendDocument(chatId, file, { ...extra, caption: text, caption_entities: ents });
  if (text) return api.sendMessage(chatId, text, { ...extra, entities: ents });
}

/** The product of a store order, when it has an after-payment message. */
export async function afterPayProduct(apps: Apps, storeOrderId: number): Promise<CustomerProduct | null> {
  if (!apps.store) return null;
  const order = await apps.store.db.getOrderById(storeOrderId);
  const p = order ? await apps.store.db.getCustomerProductById(order.customer_product_id) : undefined;
  return hasAfterPay(p) ? p : null;
}

/**
 * A store-bot file as an upload for another bot (file_ids are per bot). null on any failure.
 * shortcut: downloads on every order (Bot API limit 20 MB); cache the support bot's file_id if orders get frequent.
 */
export async function storeFileForUpload(apps: Apps, fileId: string, type: 'photo' | 'document'): Promise<InputFile | null> {
  try {
    const f = await apps.store!.api.getFile(fileId);
    if (!f.file_path) return null;
    const res = await apps.fetch('https://api.telegram.org/file/bot' + apps.store!.cfg.token + '/' + f.file_path);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const name = f.file_path.split('/').pop() || (type === 'photo' ? 'photo.jpg' : 'guide.pdf');
    return new InputFile(new Uint8Array(await res.arrayBuffer()), name);
  } catch (err: any) {
    console.warn('⚠️ [AfterPay] Could not fetch the store file:', err?.message ?? err);
    return null;
  }
}
