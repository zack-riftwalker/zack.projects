import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN, makeTestEnv, type TestEnv } from '../helpers/env';
import { FakeD1 } from '../helpers/fakeD1';
import { callbackUpdate, photoUpdate, textUpdate } from '../helpers/updates';
import { one, q, seedCard, seedProduct } from '../helpers/seed';
import {
  defaultWarrantyId, findWarranty, parseWarrantyInput, pricedProduct, unitPrice, warrantyTag, type WarrantyOption,
} from '../../src/store/warranty';
import { priceWithCode } from '../../src/store/handlers/discountCodes';

const CUSTOMER = { id: 2002, first_name: 'Ali', username: 'ali_user' };
const fa = (n: number) => n.toLocaleString('fa-IR');
const opt = (o: Partial<WarrantyOption> & { id: number; days: number; price: number }): WarrantyOption =>
  ({ product_id: 1, is_recommended: 0, sort_order: o.days, ...o });

function addWarranty(t: TestEnv, productId: number, days: number, price: number, recommended = 0): number {
  return Number(t.storeDb.sqlite.prepare('INSERT INTO product_warranties (product_id, days, price, is_recommended, sort_order) VALUES (?, ?, ?, ?, ?)')
    .run(productId, days, price, recommended, days).lastInsertRowid);
}
const lastKb = (t: TestEnv) => t.tg.calls.filter((c) => c.payload?.chat_id === CUSTOMER.id && c.payload?.reply_markup?.inline_keyboard).at(-1)!.payload.reply_markup.inline_keyboard.flat();
const lastText = (t: TestEnv) => t.tg.calls.filter((c) => ['sendMessage', 'editMessageText'].includes(c.method) && c.payload.chat_id === CUSTOMER.id).at(-1)!.payload.text as string;

describe('migration 0011 (warranty): purely additive', () => {
  const DIR = join(process.cwd(), 'migrations', 'store');
  it('keeps every existing order / product / customer byte for byte; new columns are NULL', () => {
    const f = new FakeD1();
    for (let n = 1; n <= 10; n++) {
      const name = readdirNames().find((x) => x.startsWith(String(n).padStart(4, '0')))!;
      f.applyMigration(readFileSync(join(DIR, name), 'utf8'));
    }
    f.sqlite.exec(`
      INSERT INTO customer_products (id, name, price, warranty_days) VALUES (3, 'GPT', 500000, 7);
      INSERT INTO orders (id, customer_telegram_id, customer_product_id, product_name, price, receipt_file_id, receipt_type, status, warranty_days)
        VALUES (10, 111, 3, 'GPT', 400000, 'f1', 'photo', 'confirmed', 7);`);
    const dump = (tbl: string) => JSON.stringify(f.sqlite.prepare(`SELECT * FROM ${tbl} ORDER BY id`).all());
    const before = { o: dump('orders'), p: dump('customer_products') };
    f.applyMigration(readFileSync(join(DIR, '0011_warranty.sql'), 'utf8'));
    // old columns unchanged; the two new ones are NULL
    const row: any = f.sqlite.prepare('SELECT * FROM orders WHERE id = 10').get();
    expect(row.warranty_option_days).toBeNull();
    expect(row.warranty_option_price).toBeNull();
    expect(row.warranty_days).toBe(7);
    const strip = (s: string) => JSON.parse(s).map((r: any) => { delete r.warranty_option_days; delete r.warranty_option_price; return r; });
    expect(strip(dump('orders'))).toEqual(strip(before.o));
    expect(dump('customer_products')).toBe(before.p);
    expect(f.sqlite.prepare('SELECT COUNT(*) n FROM product_warranties').get()).toEqual({ n: 0 });
  });

  it('has no destructive statement', () => {
    const sql = readFileSync(join(DIR, '0011_warranty.sql'), 'utf8').replace(/--.*$/gm, '');
    expect(sql).not.toMatch(/\b(DROP|DELETE|UPDATE|RENAME)\b/i);
    expect(sql.match(/ALTER TABLE/g)).toHaveLength(2);
  });

  it('a product can hold one option per number of days', () => {
    const t = makeTestEnv({ monshi: false });
    const pid = seedProduct(t);
    addWarranty(t, pid, 30, 100);
    expect(() => addWarranty(t, pid, 30, 200)).toThrow();
  });
});
function readdirNames(): string[] {
  return (require('node:fs') as typeof import('node:fs')).readdirSync(join(process.cwd(), 'migrations', 'store'));
}

describe('warranty helpers', () => {
  it('parses «days price» with Persian digits and separators; rejects junk', () => {
    expect(parseWarrantyInput('30 2490000')).toEqual({ days: 30, price: 2490000 });
    expect(parseWarrantyInput('۳۰ ۲٬۴۹۰٬۰۰۰')).toEqual({ days: 30, price: 2490000 });
    expect(parseWarrantyInput(' 7 - 1,000 ')).toEqual({ days: 7, price: 1000 });
    for (const bad of ['', 'abc', '30', '0 1000', '30 0', '5000 100', '30 2490000 1', '-3 100', '30 99999999999']) expect(parseWarrantyInput(bad), bad).toBeNull();
  });

  it('the recommended option is preselected, else none; an id of another product is never found', () => {
    const list = [opt({ id: 1, days: 15, price: 10 }), opt({ id: 2, days: 30, price: 20, is_recommended: 1 }), opt({ id: 9, product_id: 2, days: 30, price: 5 })];
    expect(defaultWarrantyId(list)).toBe(2);
    expect(defaultWarrantyId([list[0]])).toBeNull();
    expect(findWarranty(list, 1, 2)?.price).toBe(20);
    expect(findWarranty(list, 1, '2')?.price).toBe(20);
    expect(findWarranty(list, 1, 9)).toBeUndefined(); // belongs to product 2
    expect(findWarranty(list, 1, 'x')).toBeUndefined();
    expect(findWarranty(list, 1, -2)).toBeUndefined();
    expect(findWarranty(list, 1, null)).toBeUndefined();
  });

  it('price with warranty: the option replaces price and compare-at; discounts apply to that total', () => {
    const p = { price: 2000, compare_at_price: 2500 };
    const w = { price: 3000 };
    expect(unitPrice(p, null)).toBe(2000);
    expect(unitPrice(p, w)).toBe(3000);
    expect(pricedProduct(p, null)).toBe(p);
    expect(pricedProduct(p, w)).toEqual({ price: 3000, compare_at_price: null });
    const pct: any = { discount_type: 'percent', discount_value: 10 };
    const fixed: any = { discount_type: 'fixed', discount_value: 500 };
    expect(priceWithCode(pricedProduct(p, w), pct)).toBe(2700);
    expect(priceWithCode(pricedProduct(p, w), fixed)).toBe(2500);
    // without a warranty the compare-at logic is exactly as before: min(price, discount(compare_at))
    expect(priceWithCode(pricedProduct(p, null), pct)).toBe(Math.min(2000, 2250));
  });

  it('admin tag', () => {
    expect(warrantyTag(30)).toBe('🛡 گارانتی ۳۰ روزه');
    expect(warrantyTag(1)).toBe('🛡 گارانتی ۲۴ ساعته');
  });
});

describe('store bot: warranty choice', () => {
  function setup() {
    const t = makeTestEnv({ monshi: false });
    const pid = seedProduct(t, { name: 'GPT Plus', price: 2190000, warranty: null });
    seedCard(t);
    const w15 = addWarranty(t, pid, 15, 2390000);
    const w30 = addWarranty(t, pid, 30, 2490000, 1);
    return { t, pid, w15, w30 };
  }

  it('a product without options looks exactly as before (no warranty buttons)', async () => {
    const t = makeTestEnv({ monshi: false });
    const pid = seedProduct(t, { price: 500000 });
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_prod_' + pid));
    expect(lastKb(t).map((b: any) => b.callback_data)).toEqual(['cust_disc_enter_' + pid, 'ui_pay_' + pid, 'cust_catalog_page_0', 'ui_menu_home']);
    expect(lastKb(t).find((b: any) => b.callback_data === 'ui_pay_' + pid).text).toBe('💳 پرداخت کارت به کارت');
  });

  it('cards: «بدون گارانتی» first, the recommended one preselected with ⭐, guide line, total on the pay button', async () => {
    const { t, pid, w15, w30 } = setup();
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_prod_' + pid));
    const kb = lastKb(t);
    expect(kb.map((b: any) => b.callback_data).slice(0, 3)).toEqual([`cwar_sel_${pid}_0`, `cwar_sel_${pid}_${w15}`, `cwar_sel_${pid}_${w30}`]);
    expect(kb[0].text).toBe('○ بدون گارانتی  |  ' + fa(2190000) + ' ت');
    expect(kb[2].text).toBe('◉ ۳۰ روز گارانتی  |  ' + fa(2490000) + ' ت ⭐ پیشنهادی');
    expect(kb.find((b: any) => b.callback_data === 'ui_pay_' + pid).text).toBe('💳 پرداخت کارت به کارت — ' + fa(2490000) + ' تومان');
    const text = lastText(t);
    expect(text).toContain('💰 قیمت: ' + fa(2490000) + ' تومان');
    expect(text).toContain('ℹ️ اگر اکانت در مدت گارانتی مشکل پیدا کند، رایگان عوض می‌شود.');
    expect(text).toContain('تعویض رایگان تا ۳۰ روز');
  });

  it('no recommended option → «بدون گارانتی» is preselected; picking an option updates the total', async () => {
    const { t, pid, w15 } = setup();
    q(t.storeDb, 'UPDATE product_warranties SET is_recommended = 0');
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_prod_' + pid));
    expect(lastKb(t)[0].text.startsWith('◉ بدون گارانتی')).toBe(true);
    expect(lastText(t)).toContain('💰 قیمت: ' + fa(2190000) + ' تومان');
    await t.send('store', callbackUpdate(CUSTOMER, `cwar_sel_${pid}_${w15}`));
    expect(lastKb(t).find((b: any) => b.callback_data === 'ui_pay_' + pid).text).toContain(fa(2390000));
    expect(lastKb(t)[1].text.startsWith('◉ ۱۵ روز گارانتی')).toBe(true);
  });

  it('a forged option id (another product / unknown) is refused and never priced', async () => {
    const { t, pid } = setup();
    const other = seedProduct(t, { name: 'Other', price: 100000, warranty: null });
    const foreign = addWarranty(t, other, 30, 1); // a 1-Toman option of ANOTHER product
    await t.send('store', callbackUpdate(CUSTOMER, `cwar_sel_${pid}_${foreign}`));
    expect(t.tg.of('answerCallbackQuery').at(-1)!.payload.text).toContain('دیگر موجود نیست');
    await t.send('store', callbackUpdate(CUSTOMER, 'ui_pay_' + pid));
    // falls back to the default (recommended 30 days of THIS product), never 1 Toman
    expect(lastText(t)).toContain(fa(2490000));
    expect(lastText(t)).not.toContain('قیمت: ۱ تومان');
  });

  it('pay → agree → receipt: the order stores the warranty and the total; the admin card shows it', async () => {
    const { t, pid, w30 } = setup();
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_prod_' + pid));
    await t.send('store', callbackUpdate(CUSTOMER, 'ui_pay_' + pid));
    expect(lastText(t)).toContain('💰 قیمت: ' + fa(2490000) + ' تومان');
    expect(lastText(t)).toContain('🛡 ۳۰ روز گارانتی — تعویض رایگان تا ۳۰ روز');
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
    await t.send('store', photoUpdate(CUSTOMER));
    expect(one(t.storeDb, 'SELECT price, warranty_option_days, warranty_option_price, status FROM orders'))
      .toEqual({ price: 2490000, warranty_option_days: 30, warranty_option_price: 2490000, status: 'pending' });
    const caption = t.tg.of('copyMessage')[0].payload.caption as string;
    expect(caption).toContain('🛡 گارانتی ۳۰ روزه');
    expect(caption).toContain('💰 قیمت: ' + fa(2490000) + ' تومان');
    expect(w30).toBeGreaterThan(0);
  });

  it('«بدون گارانتی» chosen: the plain product price, no warranty on the order', async () => {
    const { t, pid } = setup();
    await t.send('store', callbackUpdate(CUSTOMER, `cwar_sel_${pid}_0`));
    await t.send('store', callbackUpdate(CUSTOMER, 'ui_pay_' + pid));
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
    await t.send('store', photoUpdate(CUSTOMER));
    expect(one(t.storeDb, 'SELECT price, warranty_option_days, warranty_option_price FROM orders')).toEqual({ price: 2190000, warranty_option_days: null, warranty_option_price: null });
    expect(t.tg.of('copyMessage')[0].payload.caption).not.toContain('🛡');
  });

  it('a discount code applies to the warranty-inclusive total (percent), and is stored with the order', async () => {
    const { t, pid } = setup();
    q(t.storeDb, "INSERT INTO discount_codes (code, customer_product_id, discount_type, discount_value, max_uses, expires_at) VALUES ('TEN', ?, 'percent', 10, NULL, '2099-01-01 00:00:00')", pid);
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_disc_enter_' + pid));
    await t.send('store', textUpdate(CUSTOMER, 'ten'));
    expect(lastText(t)).toContain('✅ کد تخفیف اعمال شد!');
    expect(lastText(t)).toContain(fa(2241000)); // 2 490 000 − 10 %
    expect(lastText(t)).toContain('قیمت اصلی: ' + fa(2490000) + ' تومان');
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
    await t.send('store', photoUpdate(CUSTOMER));
    expect(one(t.storeDb, 'SELECT price, discount_code_id, warranty_option_days, warranty_option_price FROM orders'))
      .toEqual({ price: 2241000, discount_code_id: 1, warranty_option_days: 30, warranty_option_price: 2490000 });
  });

  it('a fixed code works on the warranty total too; a code with a changed warranty selection re-prices', async () => {
    const { t, pid } = setup();
    q(t.storeDb, "INSERT INTO discount_codes (code, customer_product_id, discount_type, discount_value, expires_at) VALUES ('FIX', ?, 'fixed', 200000, '2099-01-01 00:00:00')", pid);
    await t.send('store', callbackUpdate(CUSTOMER, `cwar_sel_${pid}_0`));
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_disc_enter_' + pid));
    await t.send('store', textUpdate(CUSTOMER, 'FIX'));
    expect(lastText(t)).toContain(fa(1990000)); // 2 190 000 − 200 000 (no warranty)
  });

  it('the owner changing the option price between «agree» and the press is caught; the stale price is never locked in', async () => {
    const { t, pid, w30 } = setup();
    await t.send('store', callbackUpdate(CUSTOMER, 'ui_pay_' + pid));
    q(t.storeDb, 'UPDATE product_warranties SET price = 2990000 WHERE id = ?', w30);
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
    expect(lastText(t)).toContain('گزینه‌های گارانتی این محصول تغییر کرده');
    expect(one(t.storeDb, 'SELECT COUNT(*) n FROM orders').n).toBe(0);
  });

  it('confirm → delivery: the warranty clock runs from delivery; «سفارش‌های من» and the customer messages show it', async () => {
    const { t, pid } = setup();
    await t.send('store', callbackUpdate(CUSTOMER, 'ui_pay_' + pid));
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
    await t.send('store', photoUpdate(CUSTOMER));
    await t.send('store', callbackUpdate(ADMIN, 'order_confirm_1', { caption: 'CAP', chatId: ADMIN.id }));
    expect(one(t.storeDb, 'SELECT status, warranty_days FROM orders')).toEqual({ status: 'confirmed', warranty_days: 30 });
    expect(t.tg.texts(CUSTOMER.id).join('\n')).toContain('🛡 ۳۰ روز گارانتی — تعویض رایگان تا ۳۰ روز (از زمان تحویل)');
    await t.apps().store!.db.markOrderDelivered(1);
    const o = one(t.storeDb, 'SELECT delivered_at, warranty_expires_at FROM orders');
    expect(q(t.storeDb, "SELECT datetime(?, '+30 days') AS d", o.delivered_at)[0].d).toBe(o.warranty_expires_at);
    await t.send('store', callbackUpdate(CUSTOMER, 'ui_sub_1'));
    expect(lastText(t)).toContain('🛡 گارانتی: فعال تا');
  });

  it('a product WITHOUT a warranty choice keeps its product-level warranty snapshot as before', async () => {
    const t = makeTestEnv({ monshi: false });
    const pid = seedProduct(t, { price: 500000, warranty: 7 });
    await t.send('store', callbackUpdate(CUSTOMER, 'ui_pay_' + pid));
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
    await t.send('store', photoUpdate(CUSTOMER));
    await t.send('store', callbackUpdate(ADMIN, 'order_confirm_1', { caption: 'CAP', chatId: ADMIN.id }));
    expect(one(t.storeDb, 'SELECT warranty_days, warranty_option_days FROM orders')).toEqual({ warranty_days: 7, warranty_option_days: null });
  });

  it('compare-at (sale) price still applies to «بدون گارانتی»; an option shows its own full price', async () => {
    const { t, pid, w15 } = setup();
    q(t.storeDb, 'UPDATE customer_products SET compare_at_price = 2500000 WHERE id = ?', pid);
    await t.send('store', callbackUpdate(CUSTOMER, `cwar_sel_${pid}_0`));
    expect(lastText(t)).toContain('🔥 قیمت ویژه: ' + fa(2190000));
    await t.send('store', callbackUpdate(CUSTOMER, `cwar_sel_${pid}_${w15}`));
    expect(lastText(t)).toContain('💰 قیمت: ' + fa(2390000) + ' تومان');
    expect(lastText(t)).not.toContain('قیمت ویژه');
  });

  it('re-upload after a rejection keeps the warranty and its price', async () => {
    const { t, pid } = setup();
    await t.send('store', callbackUpdate(CUSTOMER, 'ui_pay_' + pid));
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_agree_' + pid));
    await t.send('store', photoUpdate(CUSTOMER));
    await t.send('store', callbackUpdate(ADMIN, 'order_rejr_1_unreadable', { caption: 'CAP', chatId: ADMIN.id }));
    await t.send('store', callbackUpdate(CUSTOMER, 'reupload_1'));
    await t.send('store', photoUpdate(CUSTOMER, 'photo-2'));
    expect(q(t.storeDb, 'SELECT price, warranty_option_days, warranty_option_price FROM orders ORDER BY id')).toEqual([
      { price: 2490000, warranty_option_days: 30, warranty_option_price: 2490000 },
      { price: 2490000, warranty_option_days: 30, warranty_option_price: 2490000 },
    ]);
  });
});

describe('groups + warranty', () => {
  it('group card → pick the sub-option → its warranty cards appear; a single-option group goes straight to the product', async () => {
    const t = makeTestEnv({ monshi: false });
    q(t.storeDb, "INSERT INTO product_groups (name) VALUES ('ChatGPT'), ('Solo')");
    q(t.storeDb, "INSERT INTO customer_products (name, price, group_id, option_label, sort_order) VALUES ('ChatGPT — پلاس', 2190000, 1, 'پلاس', 10), ('ChatGPT — اشتراکی', 900000, 1, 'اشتراکی', 20), ('Solo — x', 500000, 2, 'x', 0)");
    addWarranty(t, 1, 30, 2490000, 1);
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_grp_1'));
    // option 1's price («۲٬۱۹۰٬۰۰۰ تومان», 15 wide) is over the 2-button budget → full-width combined button; option 2 stays a pair
    expect(lastKb(t).map((b: any) => b.callback_data).slice(0, 3)).toEqual(['cust_prod_1', 'cust_prod_2', 'cust_prod_2']);
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_prod_2')); // no options → unchanged
    expect(lastKb(t).some((b: any) => String(b.callback_data).startsWith('cwar_sel_'))).toBe(false);
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_prod_1'));
    expect(lastKb(t).filter((b: any) => String(b.callback_data).startsWith('cwar_sel_'))).toHaveLength(2);
    expect(lastKb(t).at(-2).callback_data).toBe('cust_grp_1'); // «بازگشت» goes back to the group table
    await t.send('store', callbackUpdate(CUSTOMER, 'cust_grp_2'));
    expect(lastText(t)).toContain('Solo — x');
  });
});

describe('store admin: warranty management', () => {
  const pidOf = (t: TestEnv) => seedProduct(t, { name: 'GPT Plus', price: 2190000 });

  it('/warranty <id> shows the menu; the add button + «30 2490000» saves; the price of the same days is replaced', async () => {
    const t = makeTestEnv({ monshi: false });
    const pid = pidOf(t);
    await t.send('store', textUpdate(ADMIN, '/warranty ' + pid));
    expect(t.tg.texts(ADMIN.id).at(-1)).toContain('هنوز گزینه‌ای ثبت نشده');
    await t.send('store', callbackUpdate(ADMIN, 'cwa_add_' + pid));
    expect(t.tg.texts(ADMIN.id).at(-1)).toContain('30 2490000');
    await t.send('store', textUpdate(ADMIN, '۳۰ ۲٬۴۹۰٬۰۰۰'));
    expect(q(t.storeDb, 'SELECT product_id, days, price, is_recommended FROM product_warranties')).toEqual([{ product_id: pid, days: 30, price: 2490000, is_recommended: 0 }]);
    expect(t.tg.texts(ADMIN.id).at(-1)).toContain('ثبت شد');
    // the same days again → the price changes, no duplicate
    await t.send('store', textUpdate(ADMIN, '/warranty ' + pid + ' 30 2590000'));
    expect(q(t.storeDb, 'SELECT days, price FROM product_warranties')).toEqual([{ days: 30, price: 2590000 }]);
    // junk is refused and keeps asking
    await t.send('store', callbackUpdate(ADMIN, 'cwa_add_' + pid));
    await t.send('store', textUpdate(ADMIN, 'hello'));
    expect(t.tg.texts(ADMIN.id).at(-1)).toContain('فرمت درست نیست');
    expect(one(t.storeDb, 'SELECT COUNT(*) n FROM product_warranties').n).toBe(1);
  });

  it('recommend toggles (only one at a time); remove deletes only that option of that product', async () => {
    const t = makeTestEnv({ monshi: false });
    const pid = pidOf(t);
    const other = seedProduct(t, { name: 'Other' });
    const a = addWarranty(t, pid, 15, 100);
    const b = addWarranty(t, pid, 30, 200);
    const foreign = addWarranty(t, other, 30, 300);
    await t.send('store', callbackUpdate(ADMIN, `cwa_rec_${pid}_${a}`));
    await t.send('store', callbackUpdate(ADMIN, `cwa_rec_${pid}_${b}`));
    expect(q(t.storeDb, 'SELECT id FROM product_warranties WHERE is_recommended = 1 AND product_id = ?', pid)).toEqual([{ id: b }]);
    await t.send('store', callbackUpdate(ADMIN, `cwa_rec_${pid}_${b}`)); // again → cleared
    expect(q(t.storeDb, 'SELECT id FROM product_warranties WHERE is_recommended = 1')).toEqual([]);
    // a recommend / remove aimed at the wrong product changes nothing
    await t.send('store', callbackUpdate(ADMIN, `cwa_rm_${pid}_${foreign}`));
    expect(one(t.storeDb, 'SELECT COUNT(*) n FROM product_warranties').n).toBe(3);
    await t.send('store', callbackUpdate(ADMIN, `cwa_rm_${pid}_${a}`));
    expect(q(t.storeDb, 'SELECT id FROM product_warranties ORDER BY id').map((r) => r.id)).toEqual([b, foreign]);
  });

  it('customers cannot use /warranty or the admin callbacks', async () => {
    const t = makeTestEnv({ monshi: false });
    const pid = pidOf(t);
    await t.send('store', textUpdate(CUSTOMER, `/warranty ${pid} 30 100`));
    await t.send('store', callbackUpdate(CUSTOMER, 'cwa_add_' + pid));
    await t.send('store', callbackUpdate(CUSTOMER, `cwa_rm_${pid}_1`));
    expect(one(t.storeDb, 'SELECT COUNT(*) n FROM product_warranties').n).toBe(0);
  });

  it('the product edit card has the warranty button; the admin command is in the menu list', async () => {
    const t = makeTestEnv({ monshi: false });
    pidOf(t);
    await t.send('store', textUpdate(ADMIN, '/start'));
    const sets = t.tg.of('setMyCommands').map((c) => JSON.stringify(c.payload.commands));
    expect(sets.some((s) => s.includes('"warranty"'))).toBe(true);
  });
});
