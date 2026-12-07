import { describe, expect, it } from 'vitest';
import { ADMIN, MONSHI_TOKEN, STORE_TOKEN, makeTestEnv, type TestEnv } from '../helpers/env';
import { callbackUpdate, documentUpdate, photoUpdate, textUpdate } from '../helpers/updates';
import { one, q, seedProduct } from '../helpers/seed';
import { connect } from '../helpers/monshi';
import { PREPARING_TEXT as MONSHI_PREPARING } from '../../src/monshi/handlers/bridge';
import { PREPARING_TEXT as STORE_PREPARING } from '../../src/store/bridgeHandlers';
import { uploadName } from '../../src/store/afterPay';

const CUSTOMER = { id: 2002, first_name: 'Ali', username: 'ali_user' };
const product = (t: TestEnv, id: number) => one(t.storeDb, 'SELECT after_pay_text, after_pay_entities, after_pay_file_id, after_pay_file_type FROM customer_products WHERE id = ?', id);

async function setAfterPay(t: TestEnv, pid: number, update: any) {
  await t.send('store', textUpdate(ADMIN, '✏️ ویرایش محصول'));
  await t.send('store', callbackUpdate(ADMIN, 'cprod_edit_select_' + pid));
  await t.send('store', callbackUpdate(ADMIN, 'cprod_edit_f_afterpay'));
  await t.send('store', update);
}

function withCaption(update: any, caption: string) {
  update.message.caption = caption;
  update.message.caption_entities = [{ type: 'bold', offset: 0, length: 4 }];
  return update;
}

async function buyAndConfirm(t: TestEnv, pid: number, supportChat = true) {
  if (supportChat) q(t.monshiDb, "INSERT INTO customers (chat_id, telegram_user_id, first_name) VALUES (?, ?, 'Ali')", CUSTOMER.id, CUSTOMER.id);
  await t.send('store', textUpdate(CUSTOMER, '/start'));
  await t.send('store', callbackUpdate(CUSTOMER, 'cust_prod_' + pid));
  await t.send('store', callbackUpdate(CUSTOMER, 'cust_disc_skip_' + pid));
  await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
  await t.send('store', photoUpdate(CUSTOMER));
  t.tg.reset();
  await t.send('store', callbackUpdate(ADMIN, 'order_confirm_1', { caption: 'CAP', chatId: ADMIN.id }));
}

describe('after-payment message', () => {
  it('upload name: keeps a real extension, adds one from the file bytes when Telegram gave none', () => {
    const pdf = new Uint8Array([37, 80, 68, 70, 45]);
    expect(uploadName('documents/file_0', pdf)).toBe('راهنما.pdf');
    expect(uploadName('documents/guide.pdf', pdf)).toBe('guide.pdf');
    expect(uploadName('photos/file_3', new Uint8Array([0xff, 0xd8, 0xff, 0]))).toBe('راهنما.jpg');
    expect(uploadName('documents/file_9', new Uint8Array([1, 2, 3, 4]))).toBe('file_9');
  });

  it('admin sets a PDF with caption → saved with entities and previewed; «حذف» clears it', async () => {
    const t = makeTestEnv({ monshi: false });
    const pid = seedProduct(t);
    await setAfterPay(t, pid, withCaption(documentUpdate(ADMIN, 'guide-pdf'), 'جیمیل خود را بفرستید'));
    expect(product(t, pid)).toEqual({
      after_pay_text: 'جیمیل خود را بفرستید', after_pay_entities: '[{"type":"bold","offset":0,"length":4}]',
      after_pay_file_id: 'guide-pdf', after_pay_file_type: 'document',
    });
    expect(t.tg.of('sendDocument', ADMIN.id).at(-1)!.payload).toMatchObject({ document: 'guide-pdf', caption: 'جیمیل خود را بفرستید' });
    expect(t.tg.texts(ADMIN.id).at(-1)).toContain('📨 پیام بعد از پرداخت: دارد + فایل');

    await t.send('store', callbackUpdate(ADMIN, 'cprod_edit_f_afterpay'));
    await t.send('store', textUpdate(ADMIN, 'حذف'));
    expect(product(t, pid)).toEqual({ after_pay_text: null, after_pay_entities: null, after_pay_file_id: null, after_pay_file_type: null });
  });

  it('confirm → support account sends «preparing», then the PDF (re-uploaded) with caption in the same chat', async () => {
    const fetched: string[] = [];
    const t = makeTestEnv({ fetch: (async (url: string) => { fetched.push(String(url)); return new Response(new Uint8Array([37, 80, 68, 70])); }) as any });
    await connect(t);
    const pid = seedProduct(t);
    await setAfterPay(t, pid, withCaption(documentUpdate(ADMIN, 'guide-pdf'), 'جیمیل خود را بفرستید'));
    await buyAndConfirm(t, pid);

    const support = t.tg.calls.filter((c) => c.token === MONSHI_TOKEN && c.payload?.chat_id === CUSTOMER.id && /^send(Message|Document)$/.test(c.method));
    expect(support.map((c) => c.method)).toEqual(['sendMessage', 'sendDocument']);
    expect(support[0].payload.text).toBe(MONSHI_PREPARING);
    expect(support[1].payload).toMatchObject({ business_connection_id: 'bc1', caption: 'جیمیل خود را بفرستید', caption_entities: [{ type: 'bold', offset: 0, length: 4 }] });
    expect(typeof support[1].payload.document).not.toBe('string'); // an upload, not the store's file_id
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).toContain('/file/bot' + STORE_TOKEN + '/documents/guide-pdf.pdf');
  });

  it('download fails → the text still goes out from the support account', async () => {
    const t = makeTestEnv();
    await connect(t);
    const pid = seedProduct(t);
    await setAfterPay(t, pid, withCaption(photoUpdate(ADMIN, 'guide-photo'), 'ایمیل بفرستید'));
    await buyAndConfirm(t, pid);
    const last = t.tg.of('sendMessage', CUSTOMER.id).at(-1)!;
    expect(last).toMatchObject({ token: MONSHI_TOKEN, payload: { text: 'ایمیل بفرستید', business_connection_id: 'bc1' } });
  });

  it('no support chat → the store bot sends «preparing» and then the photo by its own file_id', async () => {
    const t = makeTestEnv();
    await connect(t);
    const pid = seedProduct(t);
    await setAfterPay(t, pid, withCaption(photoUpdate(ADMIN, 'guide-photo'), 'ایمیل بفرستید'));
    await buyAndConfirm(t, pid, false);
    expect(t.tg.texts(CUSTOMER.id)).toContain(STORE_PREPARING);
    expect(t.tg.of('sendPhoto', CUSTOMER.id).map((c) => [c.token, c.payload.photo, c.payload.caption])).toEqual([[STORE_TOKEN, 'guide-photo', 'ایمیل بفرستید']]);
  });

  it('text only, and a product without a message sends nothing extra', async () => {
    const t = makeTestEnv();
    await connect(t);
    const pid = seedProduct(t);
    await setAfterPay(t, pid, textUpdate(ADMIN, 'لطفاً جیمیل خود را بفرستید'));
    expect(product(t, pid).after_pay_file_type).toBeNull();
    await buyAndConfirm(t, pid);
    expect(t.tg.of('sendMessage', CUSTOMER.id).filter((c) => c.token === MONSHI_TOKEN).map((c) => c.payload.text)).toEqual([MONSHI_PREPARING, 'لطفاً جیمیل خود را بفرستید']);
  });
});
