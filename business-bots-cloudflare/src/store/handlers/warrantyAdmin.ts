/**
 * Warranty options per product (round 9) — owner side. A product's menu lists its options and offers add / remove /
 * «⭐ پیشنهادی». Entry points: the «🛡 گزینه‌های گارانتی» button of the product edit card, and /warranty.
 * Typed «30 2490000» (days, full price with that warranty in Toman) goes through the supplier-input middleware
 * (kind 'war_add'), which runs before any wizard.
 */
import type { Bot } from 'grammy';
import { Markup, type InlineButton } from '../../lib/markup';
import { formatPrice, warrantyLengthText } from '../../lib/time';
import { beginSupplierInput } from '../supplierInput';
import type { StoreContext } from '../types';
import { MAX_WARRANTY_DAYS, parseWarrantyInput, sortWarranties, warrantyAdminLine } from '../warranty';

const cb = (text: string, data: string): InlineButton => Markup.button.callback(text, data);

async function menuView(ctx: StoreContext, productId: number): Promise<{ text: string; rows: InlineButton[][] } | null> {
  const product = await ctx.app.db.getCustomerProductById(productId);
  if (!product || !product.is_active) return null;
  const options = sortWarranties(await ctx.app.db.getWarranties(productId));
  const lines = [
    '🛡 گزینه‌های گارانتی «' + product.name + '»',
    '',
    '✅ بدون گارانتی — ' + formatPrice(product.price) + ' ت (قیمت خود محصول؛ همیشه اول نمایش داده می‌شود)',
    ...(options.length ? options.map((o) => '🛡 ' + warrantyAdminLine(o)) : ['', 'هنوز گزینه‌ای ثبت نشده؛ محصول مثل قبل نمایش داده می‌شود.']),
    '',
    'قیمت هر گزینه، قیمت کامل محصول «با همان گارانتی» است (تومان) و فروش‌های ویژه/قیمت زمان‌دار روی آن اثر نمی‌گذارند.',
  ];
  const rows: InlineButton[][] = [[cb('➕ افزودن گزینه', 'cwa_add_' + productId)]];
  for (const o of options) {
    rows.push([
      cb((o.is_recommended === 1 ? '⭐ ' : '☆ ') + warrantyLengthText(o.days), 'cwa_rec_' + productId + '_' + o.id),
      cb('🗑 حذف ' + warrantyLengthText(o.days), 'cwa_rm_' + productId + '_' + o.id),
    ]);
  }
  if (options.some((o) => o.is_recommended === 1)) rows.push([cb('🚫 بدون گزینه‌ی پیشنهادی', 'cwa_rec_' + productId + '_0')]);
  rows.push([cb('🔙 بازگشت', 'cprod_edit_menu')]);
  return { text: lines.join('\n'), rows };
}

async function showMenu(ctx: StoreContext, productId: number, prefix = '', edit = false): Promise<void> {
  const v = await menuView(ctx, productId);
  if (!v) {
    await ctx.reply('❌ این محصول دیگر موجود نیست.');
    return;
  }
  const text = (prefix ? prefix + '\n\n' : '') + v.text;
  if (edit) {
    await ctx.editMessageText(text, Markup.inlineKeyboard(v.rows)).catch(() => ctx.reply(text, Markup.inlineKeyboard(v.rows)));
  } else {
    await ctx.reply(text, Markup.inlineKeyboard(v.rows));
  }
}

export const WARRANTY_ADD_PROMPT =
  '🛡 تعداد روز و قیمت کامل محصول با آن گارانتی (تومان) را با یک فاصله بنویسید.\n' +
  'مثال: 30 2490000\n(اگر همان مدت قبلاً ثبت شده باشد، قیمتش عوض می‌شود.)';

/** Typed answer of the «➕ افزودن گزینه» prompt (called by the supplier-input middleware). */
export async function handleWarrantyText(ctx: StoreContext, kind: string, ref: string, text: string): Promise<boolean> {
  if (kind !== 'war_add') return false;
  const productId = parseInt(ref, 10);
  const parsed = parseWarrantyInput(text);
  if (!parsed) {
    await ctx.reply('❌ فرمت درست نیست. مثال: 30 2490000\n(روز بین ۱ تا ' + MAX_WARRANTY_DAYS + ' و قیمت به تومان)');
    return true;
  }
  const product = await ctx.app.db.getCustomerProductById(productId);
  if (!product || !product.is_active) {
    ctx.session.awaitingSupplierInput = null;
    await ctx.reply('❌ این محصول دیگر موجود نیست.');
    return true;
  }
  await ctx.app.db.upsertWarranty(productId, parsed.days, parsed.price);
  ctx.session.awaitingSupplierInput = null;
  const lower = parsed.price < product.price ? '\n⚠️ این قیمت از قیمت بدون گارانتی (' + formatPrice(product.price) + ' ت) کمتر است؛ مطمئن باشید درست است.' : '';
  await showMenu(ctx, productId, '✅ ثبت شد: ' + warrantyLengthText(parsed.days) + ' — ' + formatPrice(parsed.price) + ' ت.' + lower);
  return true;
}

export function registerWarrantyAdmin(bot: Bot<StoreContext>, isAdmin: (id: number | undefined) => boolean) {
  const deny = (ctx: StoreContext) => ctx.answerCallbackQuery('⛔️ دسترسی ندارید.');

  // /warranty → pick a product;  /warranty 12 → its menu;  /warranty 12 30 2490000 → add an option
  bot.command('warranty', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const args = (typeof ctx.match === 'string' ? ctx.match : '').trim().split(/\s+/).filter(Boolean);
    const id = args.length ? Number(args[0].replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))) : NaN;
    if (Number.isSafeInteger(id) && id > 0) {
      if (args.length > 1) {
        const parsed = parseWarrantyInput(args.slice(1).join(' '));
        if (!parsed) {
          await ctx.reply('❌ فرمت درست نیست. مثال: /warranty ' + id + ' 30 2490000');
          return;
        }
        const product = await ctx.app.db.getCustomerProductById(id);
        if (!product || !product.is_active) {
          await ctx.reply('❌ محصولی با این شماره پیدا نشد.');
          return;
        }
        await ctx.app.db.upsertWarranty(id, parsed.days, parsed.price);
        await showMenu(ctx, id, '✅ ثبت شد: ' + warrantyLengthText(parsed.days) + ' — ' + formatPrice(parsed.price) + ' ت.');
        return;
      }
      await showMenu(ctx, id);
      return;
    }
    const products = await ctx.app.db.getAllActiveCustomerProducts();
    if (!products.length) {
      await ctx.reply('محصولی ثبت نشده است.');
      return;
    }
    await ctx.reply(
      '🛡 گارانتی کدام محصول؟\n\n(یا بنویسید: /warranty شماره‌ی_محصول  یا  /warranty شماره 30 2490000)',
      Markup.inlineKeyboard(products.slice(0, 40).map((p) => [cb('#' + p.id + ' ' + p.name.slice(0, 40), 'cwa_menu_' + p.id)])),
    );
  });

  bot.callbackQuery(/^cwa_menu_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return deny(ctx);
    await ctx.answerCallbackQuery();
    await showMenu(ctx, parseInt(ctx.match![1], 10), '', true);
  });

  bot.callbackQuery(/^cwa_add_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return deny(ctx);
    const productId = parseInt(ctx.match![1], 10);
    const product = await ctx.app.db.getCustomerProductById(productId);
    if (!product || !product.is_active) {
      await ctx.answerCallbackQuery('❌ این محصول دیگر موجود نیست.');
      return;
    }
    await beginSupplierInput(ctx, 'war_add', String(productId));
    await ctx.answerCallbackQuery();
    await ctx.reply(WARRANTY_ADD_PROMPT, Markup.inlineKeyboard([[cb('❌ انصراف', 'sup_cancel_input')]]));
  });

  bot.callbackQuery(/^cwa_rm_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return deny(ctx);
    const productId = parseInt(ctx.match![1], 10);
    const removed = await ctx.app.db.removeWarranty(productId, parseInt(ctx.match![2], 10));
    await ctx.answerCallbackQuery(removed ? '🗑 حذف شد.' : 'ℹ️ این گزینه قبلاً حذف شده بود.');
    await showMenu(ctx, productId, '', true);
  });

  bot.callbackQuery(/^cwa_rec_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return deny(ctx);
    const productId = parseInt(ctx.match![1], 10);
    const wid = parseInt(ctx.match![2], 10);
    const current = (await ctx.app.db.getWarranties(productId)).find((o) => o.id === wid);
    // pressing the recommended one again clears it; 0 clears too
    const makeId = wid !== 0 && current && current.is_recommended !== 1 ? wid : null;
    await ctx.app.db.setRecommendedWarranty(productId, makeId);
    await ctx.answerCallbackQuery(makeId ? '⭐ پیشنهادی شد.' : '✅ گزینه‌ی پیشنهادی برداشته شد.');
    await showMenu(ctx, productId, '', true);
  });
}
