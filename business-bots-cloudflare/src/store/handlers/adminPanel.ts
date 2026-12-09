import type { Bot } from 'grammy';
import { Markup } from '../../lib/markup';
import { MANUAL_PURCHASE_LABEL, REFERRAL_LABEL, REPORT_LABEL, SUPPLIER_LABEL, OPEN_ORDERS_LABEL } from '../labels';
import { SOURCE_LINK_LABEL } from './sourceLink';
import { PRODUCT_ORDER_LABEL, registerProductOrder } from './productOrder';
import type { StoreContext } from '../types';

const LABEL = {
  announce: '📢 اطلاعیه‌ها',
  report: REPORT_LABEL,
  addProduct: '➕ افزودن محصول',
  editProduct: '✏️ ویرایش محصول',
  deactProduct: '🗑 حذف محصول',
  discountCode: '🎟 کد تخفیف',
  cardSettings: '💳 شماره کارت',
  referral: REFERRAL_LABEL,
  manualPurchase: MANUAL_PURCHASE_LABEL,
  supplier: SUPPLIER_LABEL,
  sourceLink: SOURCE_LINK_LABEL,
  productOrder: PRODUCT_ORDER_LABEL,
  openOrders: OPEN_ORDERS_LABEL,
};

/**
 * The panel's groups: the main keyboard shows only these (plus 📊 and 📢); tapping one swaps the keyboard to its
 * buttons. The buttons are the same texts as always, so every existing handler keeps working unchanged.
 */
const GROUPS: { label: string; hint: string; rows: string[][] }[] = [
  {
    label: '📦 سفارش‌ها', hint: 'سفارش‌های پرداخت‌شده‌ای که هنوز تحویل نشده‌اند، و ثبت خرید برای مشتری.\nبرای دیدن یک سفارش خاص بنویسید: /order شماره',
    rows: [[LABEL.openOrders], [LABEL.manualPurchase]],
  },
  {
    label: '🛍 محصولات', hint: 'افزودن، ویرایش، حذف و ترتیب محصولات فروشگاه، و لینک منبع برای تبلیغات.',
    rows: [[LABEL.addProduct, LABEL.editProduct], [LABEL.deactProduct, LABEL.productOrder], [LABEL.sourceLink]],
  },
  {
    label: '🎁 تخفیف و دعوت', hint: 'ساخت و مدیریت کدهای تخفیف، و تنظیمات جایزه‌ی دعوت دوستان.',
    rows: [[LABEL.discountCode, LABEL.referral]],
  },
  {
    label: '⚙️ تنظیمات', hint: 'شماره کارتی که به مشتری نشان داده می‌شود، و اتصال API تأمین‌کننده.',
    rows: [[LABEL.cardSettings, LABEL.supplier]],
  },
];
const BACK_LABEL = '🔙 منوی اصلی پنل';
const group = (label: string) => GROUPS.find((g) => g.label === label)!;

/** Shown with /panel (and the admin's /start): what the panel is, in three lines. */
export const PANEL_WELCOME =
  '🎛 پنل مدیریت\n\n' +
  'یک دسته را انتخاب کنید؛ دکمه‌های همان دسته باز می‌شود.\n' +
  'برای برگشت به همین صفحه «' + BACK_LABEL + '» را بزنید.';

/** Pressing any of these leaves a half-finished wizard instead of becoming its input. */
export const ADMIN_PANEL_LABELS: string[] = [...Object.values(LABEL), ...GROUPS.map((g) => g.label), BACK_LABEL];

export function adminPanelKeyboard() {
  return Markup.keyboard([
    [group('📦 سفارش‌ها').label, group('🛍 محصولات').label],
    [LABEL.report, LABEL.announce],
    [group('🎁 تخفیف و دعوت').label, group('⚙️ تنظیمات').label],
  ]).resize();
}

const DISCOUNT_SUBMENU_KB = Markup.inlineKeyboard([
  [Markup.button.callback('➕ افزودن کد تخفیف جدید', 'cprod_disc_add')],
  [Markup.button.callback('📋 لیست کدهای تخفیف', 'cprod_disc_list')],
  [Markup.button.callback('❌ بستن', 'cprod_disc_close')],
]);

export function registerAdminPanelHandler(bot: Bot<StoreContext>, isAdmin: (id: number | undefined) => boolean) {
  // Any panel button abandons a half-typed input (e.g. a custom reject reason waiting for text).
  bot.hears(ADMIN_PANEL_LABELS, async (ctx, next) => {
    if (isAdmin(ctx.from?.id) && ctx.session) {
      ctx.session.awaitingRejectReasonFor = null;
      ctx.session.awaitingReferralInput = null;
      ctx.session.awaitingSupplierInput = null;
      ctx.session.supplierWizard = null;
      ctx.session.supplierImport = null;
    }
    return next();
  });

  for (const g of GROUPS) {
    bot.hears(g.label, async (ctx, next) => {
      if (!isAdmin(ctx.from?.id)) return next();
      await ctx.reply(g.label + '\n' + g.hint, Markup.keyboard([...g.rows, [BACK_LABEL]]).resize());
    });
  }
  bot.hears(BACK_LABEL, async (ctx, next) => {
    if (!isAdmin(ctx.from?.id)) return next();
    await ctx.reply(PANEL_WELCOME, adminPanelKeyboard());
  });

  bot.hears(LABEL.announce, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.scene.enter('announce-wizard');
  });

  bot.hears(LABEL.addProduct, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.scene.enter('customer-products-wizard');
  });

  bot.hears(LABEL.editProduct, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.scene.enter('customer-products-edit-wizard');
  });

  bot.hears(LABEL.deactProduct, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.scene.enter('customer-products-deactivate-wizard');
  });

  bot.hears(LABEL.discountCode, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.reply('🎟 *مدیریت کدهای تخفیف*', { parse_mode: 'Markdown', ...DISCOUNT_SUBMENU_KB });
  });

  bot.hears(LABEL.cardSettings, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.scene.enter('store-settings-wizard');
  });

  registerProductOrder(bot, isAdmin);

  bot.hears(LABEL.sourceLink, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.scene.enter('source-link-wizard');
  });

  bot.hears(LABEL.manualPurchase, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.scene.enter('manual-purchase-wizard');
  });
}
