import { describe, expect, it } from 'vitest';
import { makeTestEnv, ADMIN } from '../helpers/env';
import { callbackUpdate, textUpdate } from '../helpers/updates';
import { one, seedProduct } from '../helpers/seed';

describe('admin panel buttons', () => {
  it('a panel button pressed mid-wizard leaves the wizard and opens its menu (not taken as wizard input)', async () => {
    const t = makeTestEnv({ monshi: false });
    seedProduct(t, {});
    await t.send('store', callbackUpdate(ADMIN, 'cprod_disc_add')); // discount wizard step 1
    t.tg.reset();
    await t.send('store', textUpdate(ADMIN, '🎟 کد تخفیف'));
    await t.send('store', textUpdate(ADMIN, '🎟 کد تخفیف'));
    expect(t.tg.texts(ADMIN.id)).toEqual(['🎟 *مدیریت کدهای تخفیف*', '🎟 *مدیریت کدهای تخفیف*']);
    expect(one(t.storeDb, 'SELECT COUNT(*) AS n FROM discount_codes').n).toBe(0);
  });

  it('a stale callback (answerCallbackQuery fails) still runs the button', async () => {
    const t = makeTestEnv({ monshi: false });
    t.tg.fail('answerCallbackQuery', () => true, 400, 'Bad Request: query is too old and response timeout expired or query ID is invalid');
    t.tg.reset();
    await t.send('store', callbackUpdate(ADMIN, 'cprod_disc_list'));
    expect(t.tg.of('editMessageText')).toHaveLength(1);
  });

  it('groups: each opens its buttons with a one-line hint; every panel button sits in exactly one group; back returns', async () => {
    const t = makeTestEnv({ monshi: false });
    const all: string[] = [];
    for (const g of ['📦 سفارش‌ها', '🛍 محصولات', '🎁 تخفیف و دعوت', '⚙️ تنظیمات']) {
      t.tg.reset();
      await t.send('store', textUpdate(ADMIN, g));
      const m = t.tg.of('sendMessage', ADMIN.id).at(-1)!.payload;
      expect(m.text.split('\n')[0]).toBe(g);
      expect(m.text.split('\n')[1].length).toBeGreaterThan(10);
      const texts = m.reply_markup.keyboard.flat().map((b: any) => b.text);
      expect(texts.at(-1)).toBe('🔙 منوی اصلی پنل');
      all.push(...texts.slice(0, -1));
    }
    expect([...all, '📊 گزارش فروش', '📢 اطلاعیه‌ها'].sort()).toEqual([
      '📦 سفارش‌های در حال انجام', '🛒 ثبت خرید مشتری', '➕ افزودن محصول', '✏️ ویرایش محصول', '🗑 حذف محصول', '↕️ ترتیب محصولات',
      '🔗 لینک منبع', '🎟 کد تخفیف', '🎁 دعوت دوستان', '💳 شماره کارت', '🔌 API تأمین‌کننده', '📊 گزارش فروش', '📢 اطلاعیه‌ها',
    ].sort());

    // a button inside a group still works as before
    t.tg.reset();
    await t.send('store', textUpdate(ADMIN, '🎟 کد تخفیف'));
    expect(t.tg.texts(ADMIN.id)).toEqual(['🎟 *مدیریت کدهای تخفیف*']);

    t.tg.reset();
    await t.send('store', textUpdate(ADMIN, '🔙 منوی اصلی پنل'));
    expect(t.tg.of('sendMessage', ADMIN.id).at(-1)!.payload.reply_markup.keyboard).toHaveLength(3);
  });

  it('a customer typing a group name gets the normal storefront, not the panel', async () => {
    const t = makeTestEnv({ monshi: false });
    await t.send('store', textUpdate({ id: 2002, first_name: 'C' }, '⚙️ تنظیمات'));
    const texts = t.tg.calls.map((c) => JSON.stringify(c.payload ?? {})).join('\n');
    expect(texts).not.toContain('شماره کارتی که به مشتری');
  });
});
