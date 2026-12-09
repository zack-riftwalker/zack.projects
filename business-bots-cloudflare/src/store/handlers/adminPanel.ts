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

/** Pressing any of these leaves a half-finished wizard instead of becoming its input. */
export const ADMIN_PANEL_LABELS: string[] = Object.values(LABEL);

export function adminPanelKeyboard() {
  return Markup.keyboard([
    [LABEL.openOrders],
    [LABEL.announce, LABEL.report],
    [LABEL.addProduct, LABEL.editProduct],
    [LABEL.deactProduct, LABEL.discountCode],
    [LABEL.cardSettings, LABEL.referral],
    [LABEL.manualPurchase, LABEL.sourceLink],
    [LABEL.productOrder, LABEL.supplier],
  ]).resize();
}

const DISCOUNT_SUBMENU_KB = Markup.inlineKeyboard([
  [Markup.button.callback('➕ افزودن کد تخفیف جدید', 'cprod_disc_add')],
  [Markup.button.callback('📋 لیست کدهای تخفیف', 'cprod_disc_list')],
  [Markup.button.callback('❌ بستن', 'cprod_disc_close')],
]);

export function registerAdminPanelHandler(bot: Bot<StoreContext>, isAdmin: (id: number | undefined) => boolean) {
  // Any panel button abandons a half-typed input (e.g. a custom reject reason waiting for text).
  bot.hears(Object.values(LABEL), async (ctx, next) => {
    if (isAdmin(ctx.from?.id) && ctx.session) {
      ctx.session.awaitingRejectReasonFor = null;
      ctx.session.awaitingReferralInput = null;
      ctx.session.awaitingSupplierInput = null;
      ctx.session.supplierWizard = null;
      ctx.session.supplierImport = null;
    }
    return next();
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
