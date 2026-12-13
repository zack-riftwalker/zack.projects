import { describe, expect, it } from 'vitest';
import { ADMIN, ADMIN2, MONSHI_TOKEN, STORE_TOKEN, makeTestEnv, type TestEnv } from '../helpers/env';
import { callbackUpdate, photoUpdate, textUpdate } from '../helpers/updates';
import { one, q, seedCard, seedProduct } from '../helpers/seed';
import { connect } from '../helpers/monshi';
import { completionText } from '../../src/store/bridgeHandlers';
import { formatJalaliLong, parseLocalDateTime } from '../../src/lib/time';

const CUSTOMER = { id: 2002, first_name: 'Ali', username: 'ali_user' };
const storeOrder = (t: TestEnv) => one(t.storeDb, 'SELECT * FROM orders WHERE id = 1');
const toCustomer = (t: TestEnv, token: string) =>
  t.tg.calls.filter((c) => c.token === token && c.method === 'sendMessage' && c.payload?.chat_id === CUSTOMER.id).map((c) => c.payload.text as string);

async function buyAndConfirm(t: TestEnv, warranty: number | null = 1) {
  seedCard(t);
  const pid = seedProduct(t, { name: 'Gemini Pro', warranty });
  q(t.monshiDb, "INSERT INTO customers (chat_id, telegram_user_id, first_name) VALUES (?, ?, 'Ali')", CUSTOMER.id, CUSTOMER.id);
  await t.send('store', textUpdate(CUSTOMER, '/start'));
  await t.send('store', callbackUpdate(CUSTOMER, 'cust_prod_' + pid));
  await t.send('store', callbackUpdate(CUSTOMER, 'ui_pay_' + pid));
  await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
  await t.send('store', photoUpdate(CUSTOMER));
  await t.send('store', callbackUpdate(ADMIN, 'order_confirm_1', { caption: 'CAP', chatId: ADMIN.id }));
  t.tg.reset();
  return pid;
}

describe('terms acceptance before payment', () => {
  it('no card number and no order until «✅ همه موارد بالا را خواندم و می‌پذیرم»; the press is saved on the order', async () => {
    const t = makeTestEnv({ monshi: false });
    seedCard(t);
    const pid = seedProduct(t, { terms: 'ضمانت فقط ۲۴ ساعت' });
    await t.send('store', textUpdate(CUSTOMER, '/start'));
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_prod_' + pid));
    await t.send('store', callbackUpdate(CUSTOMER, 'ui_pay_' + pid));
    const shown = t.tg.calls.filter((c) => c.payload?.chat_id === CUSTOMER.id).map((c) => JSON.stringify(c.payload)).join('\n');
    expect(shown).toContain('✅ همه موارد بالا را خواندم و می‌پذیرم');
    expect(shown).not.toContain('6037');

    // a receipt before accepting is not an order
    await t.send('store', photoUpdate(CUSTOMER));
    expect(q(t.storeDb, 'SELECT id FROM orders')).toHaveLength(0);

    t.tg.reset();
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid)); // a second press: still one order later
    expect(JSON.stringify(t.tg.calls.map((c) => c.payload))).toContain('6037');
    await t.send('store', photoUpdate(CUSTOMER));
    const rows = q(t.storeDb, 'SELECT customer_telegram_id, customer_username, product_name, terms_accepted_at FROM orders');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ customer_telegram_id: CUSTOMER.id, customer_username: 'ali_user', product_name: 'GPT Plus' });
    expect(rows[0].terms_accepted_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const caption = t.tg.calls.find((c) => c.payload?.chat_id === ADMIN.id && c.payload?.caption?.includes('رسید'))!.payload.caption;
    expect(caption).toContain('📜 شرایط را پذیرفته: ');
  });
});

describe('warranty in the completion message', () => {
  it('formats the end in Tehran time with a Jalali date; one day reads «۲۴ ساعت»', () => {
    expect(formatJalaliLong('2026-12-10 14:30:00')).toBe('ساعت ۱۴:۳۰ پنج‌شنبه ۱۹ آذر ۱۴۰۵');
    const text = completionText({ warranty_days: 1, warranty_expires_at: '2026-12-10 14:30:00' });
    expect(text.split('\n').slice(0, 3)).toEqual(['🎉 سفارش شما تکمیل شد!', '', '🛡 گارانتی: ۲۴ ساعت — معتبر تا ساعت ۱۴:۳۰ پنج‌شنبه ۱۹ آذر ۱۴۰۵']);
    expect(completionText({ warranty_days: 7, warranty_expires_at: '2026-12-16 09:05:00' })).toContain('🛡 گارانتی: ۷ روز — معتبر تا ساعت ۰۹:۰۵ چهارشنبه ۲۵ آذر ۱۴۰۵');
    expect(completionText({ warranty_days: null, warranty_expires_at: null })).not.toContain('گارانتی');
  });

  it('delivered from the open-orders list → support account sends it; the end is delivery + 24 h', async () => {
    const t = makeTestEnv();
    await connect(t);
    await buyAndConfirm(t, 1);
    await t.send('store', callbackUpdate(ADMIN, 'oo_dlv_1', { text: '📦 سفارش‌های در حال انجام (1)' }));
    const o = storeOrder(t);
    expect(o.status).toBe('delivered');
    expect(parseLocalDateTime(o.warranty_expires_at)! - parseLocalDateTime(o.delivered_at)!).toBe(24 * 3600_000);
    expect(toCustomer(t, MONSHI_TOKEN)).toEqual([completionText(o)]);
    expect(toCustomer(t, MONSHI_TOKEN)[0]).toContain('🛡 گارانتی: ۲۴ ساعت — معتبر تا ' + formatJalaliLong(o.warranty_expires_at));
    expect(one(t.monshiDb, 'SELECT status FROM orders').status).toBe('delivered');

    // a second press (stale list / other admin) sends nothing again
    t.tg.reset();
    await t.send('store', callbackUpdate(ADMIN2, 'oo_dlv_1', { text: '📦 سفارش‌های در حال انجام (1)' }));
    expect(toCustomer(t, MONSHI_TOKEN)).toHaveLength(0);
    expect(toCustomer(t, STORE_TOKEN)).toHaveLength(0);
  });
});

describe('open orders list (/orders, panel button)', () => {
  it('lists paid orders with name, @username and id; non-admins get nothing', async () => {
    const t = makeTestEnv();
    await connect(t);
    await buyAndConfirm(t);
    await t.send('store', textUpdate(ADMIN, '/orders'));
    const msg = t.tg.of('sendMessage', ADMIN.id).at(-1)!.payload;
    expect(msg.text).toContain('#1</b> — Gemini Pro');
    expect(msg.text).toContain('@ali_user');
    expect(msg.text).toContain('<code>2002</code>');
    expect(msg.reply_markup.inline_keyboard.flat().slice(0, 3).map((b: any) => b.callback_data)).toEqual(['oo_noop', 'oo_dlv_1', 'oo_cx_1']);

    t.tg.reset();
    await t.send('store', textUpdate(ADMIN, '📦 سفارش‌های در حال انجام'));
    expect(t.tg.of('sendMessage', ADMIN.id)).toHaveLength(1);

    t.tg.reset();
    await t.send('store', callbackUpdate(CUSTOMER, 'oo_cxok_1'));
    expect(storeOrder(t).status).toBe('confirmed');
  });

  it('cancel asks once more, then cancels in store and monshi and tells the customer', async () => {
    const t = makeTestEnv();
    await connect(t);
    await buyAndConfirm(t);
    await t.send('store', callbackUpdate(ADMIN, 'oo_cx_1', { text: '⏰ هشدار سفارش معطل!' }));
    expect(storeOrder(t).status).toBe('confirmed');
    expect(t.tg.of('editMessageReplyMarkup', ADMIN.id).at(-1)!.payload.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data))
      .toEqual(['oo_cxok_1', 'oo_back_1']);

    await t.send('store', callbackUpdate(ADMIN, 'oo_cxok_1', { text: '⏰ هشدار سفارش معطل!' }));
    expect(storeOrder(t)).toMatchObject({ status: 'cancelled', refund_status: 'pending', cancelled_by: ADMIN.id });
    expect(one(t.monshiDb, 'SELECT status FROM orders').status).toBe('cancelled');
    expect(toCustomer(t, STORE_TOKEN)).toHaveLength(1);
    expect(toCustomer(t, STORE_TOKEN)[0]).toContain('❌ سفارش «Gemini Pro» لغو شد.');

    // pressed again: nothing more
    t.tg.reset();
    await t.send('store', callbackUpdate(ADMIN, 'oo_cxok_1', { text: '⏰ هشدار سفارش معطل!' }));
    expect(toCustomer(t, STORE_TOKEN)).toHaveLength(0);
  });

  it('two concurrent ✅ taps (store list + support chat) send exactly one completion message', async () => {
    const t = makeTestEnv();
    await connect(t);
    await buyAndConfirm(t);
    await Promise.all([
      t.send('store', callbackUpdate(ADMIN, 'oo_dlv_1', { text: '📦 سفارش‌های در حال انجام (1)' })),
      t.send('store', callbackUpdate(ADMIN2, 'oo_dlv_1', { text: '📦 سفارش‌های در حال انجام (1)' })),
    ]);
    const all = [...toCustomer(t, MONSHI_TOKEN), ...toCustomer(t, STORE_TOKEN)].filter((x) => x.startsWith('🎉'));
    expect(all).toHaveLength(1);
    expect(storeOrder(t).status).toBe('delivered');
  });

  it('cancel after monshi already delivered is refused (no «cancelled» message after «completed»)', async () => {
    const t = makeTestEnv();
    await connect(t);
    await buyAndConfirm(t);
    q(t.monshiDb, "UPDATE orders SET status = 'delivered'"); // delivered in the support chat a moment ago, store not yet marked
    await t.send('store', callbackUpdate(ADMIN, 'oo_cxok_1', { text: '⏰ هشدار' }));
    expect(storeOrder(t).status).toBe('confirmed');
    expect(toCustomer(t, STORE_TOKEN)).toHaveLength(0);
    // and ✅ now only repairs the store side, without a second message
    await t.send('store', callbackUpdate(ADMIN, 'oo_dlv_1', { text: '⏰ هشدار' }));
    expect(storeOrder(t).status).toBe('delivered');
    expect([...toCustomer(t, MONSHI_TOKEN), ...toCustomer(t, STORE_TOKEN)]).toHaveLength(0);
  });

  it('after a cancel the admin gets the «✅ بازپرداخت انجام شد» button; the alert keeps its formatting', async () => {
    const t = makeTestEnv();
    await connect(t);
    await buyAndConfirm(t);
    const entities = [{ type: 'bold', offset: 0, length: 5 }];
    const update = callbackUpdate(ADMIN, 'oo_cxok_1', { text: '⏰ هشدار سفارش معطل!' });
    update.callback_query.message.entities = entities;
    await t.send('store', update);
    expect(t.tg.of('editMessageText', ADMIN.id).at(-1)!.payload).toMatchObject({ text: '⏰ هشدار سفارش معطل!\n\n❌ لغو شد.', entities });
    expect(t.tg.of('sendMessage', ADMIN.id).at(-1)!.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe('fo_refund_1');
  });

  it('a long list stays under Telegram\'s 4096 characters', async () => {
    const t = makeTestEnv({ monshi: false });
    const pid = seedProduct(t);
    for (let i = 0; i < 20; i++) {
      q(t.storeDb, 'INSERT INTO customers (telegram_id, display_name) VALUES (?, ?)', 3000 + i, 'ن'.repeat(120));
      q(t.storeDb, `INSERT INTO orders (customer_telegram_id, customer_product_id, product_name, price, receipt_file_id, receipt_type, status, decided_at, customer_username)
        VALUES (?, ?, ?, 5, 'f', 'photo', 'confirmed', datetime('now','+03:30'), ?)`, 3000 + i, pid, 'م'.repeat(100), 'u'.repeat(32));
    }
    await t.send('store', textUpdate(ADMIN, '/orders'));
    const msg = t.tg.of('sendMessage', ADMIN.id).at(-1)!.payload;
    expect(msg.text.length).toBeLessThan(4096);
    expect(msg.text).toContain('سفارش دیگر');
  });

  it('the stalled alert names the customer and carries the deliver/cancel buttons', async () => {
    const t = makeTestEnv({ monshi: false });
    const pid = seedProduct(t);
    q(t.storeDb, "INSERT INTO customers (telegram_id, display_name) VALUES (2002, 'Ali')");
    q(t.storeDb, `INSERT INTO orders (customer_telegram_id, customer_product_id, product_name, price, receipt_file_id, receipt_type, status, decided_at, customer_username)
      VALUES (2002, ?, 'GPT Plus', 5, 'f', 'photo', 'confirmed', datetime('now','+03:30','-21 hours'), 'ali_user')`, pid);
    await t.cron(new Date(Date.UTC(2026, 9, 6, 7, 0)));
    const alert = t.tg.of('sendMessage', ADMIN.id)[0].payload;
    expect(alert.text).toContain('هشدار سفارش معطل!');
    expect(alert.text).toContain('>Ali</a> (@ali_user) — <code>2002</code>');
    expect(alert.parse_mode).toBe('HTML');
    expect(alert.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data)).toEqual(['oo_dlv_1', 'oo_cx_1']);
  });
});
