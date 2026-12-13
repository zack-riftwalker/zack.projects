import type { Bot } from 'grammy';
import type { StoreApp } from '../../apps';
import { onPurchaseConfirmed } from '../referrals';
import { getCustomerSummary } from '../customerSummary';
import { Markup, type InlineButton } from '../../lib/markup';
import { ensureUiV2, showMainMenu, showScreen, HOME_BTN, RichText, withHeader } from '../ui';
import { BudgetExceededError } from '../../lib/budget';
import { tehranDateTime } from '../../lib/time';
import { storeOrderPaid } from '../../bridge';
import { isAdminId } from '../config';
import {
  escapeMarkdown, escapeHtml, formatPrice, buildPagedKeyboard, formatJalaliDate, parseLocalDateTime,
} from '../utils';
import {
  loadCatalogEntries, sortOptions, optionRowLabels, optionRowIsSplit, optionButtonLabel, groupHeaderText, priceLines, priceStrikeEntity, hasCompareAt, type CatalogEntry,
} from '../catalog';
import { customerContactRow, customerRefHtml, sendToAdmins } from '../customerRef';
import {
  validateDiscountCode, validateDiscountCodeForOrder, priceWithCode, discountErrorText,
} from './discountCodes';
import { formatCardNumber } from './storeSettings';
import { buildReceiptCaption, deliverReceiptToAdmins } from '../services/receiptDelivery';
import {
  ACTIVATION_CONTACT, DUPLICATE_REASON_TEXT, MAX_REJECT_REASON_LENGTH, MY_SUBS_LABEL, REFERRAL_LABEL, REJECT_REASONS, RENEWAL_NOTE, STOREFRONT_LABEL, SUPPLIER_CONFIRM_TEXT,
} from '../labels';
import { markSupplierFulfillment, sourceSummary, startSupplierFulfillment } from '../suppliers/engine';
import type { StoreContext } from '../types';
import type { CustomerProduct, Order } from '../db';
import {
  unitPrice, WARRANTY_GUIDE, WARRANTY_NONE_TITLE, WARRANTY_NONE_LINE, defaultWarrantyId, findWarranty, pricedProduct, sortWarranties,
  warrantyLine, warrantyTag, warrantyTitle, type WarrantyOption,
} from '../warranty';

export { STOREFRONT_LABEL, MY_SUBS_LABEL, RENEWAL_NOTE };

const MS_PER_DAY = 86400000;
/** A receipt must follow the «agree» step within this time; older drafts (old price / code) are dropped. */
export const RECEIPT_DRAFT_TTL_MS = MS_PER_DAY;

/** The pending receipt draft, or null — an expired (or pre-TTL, undated) draft is cleared. */
async function receiptDraft(ctx: StoreContext) {
  const d = ctx.session?.awaitingReceiptFor;
  if (!d) return null;
  if (!d.createdAt || ctx.app.apps.now().getTime() - d.createdAt > RECEIPT_DRAFT_TTL_MS) {
    ctx.session.awaitingReceiptFor = null;
    await dropCheckoutDraft(ctx, ctx.from?.id);
    return null;
  }
  return d;
}

/** Best-effort (§4.1): forgetting the abandoned-cart row must never break the main flow. */
export async function dropCheckoutDraft(ctx: Pick<StoreContext, 'app'>, customerId: number | undefined): Promise<void> {
  if (customerId === undefined) return;
  try {
    await ctx.app.db.deleteCheckoutDraft(customerId);
  } catch (err: any) {
    if (err instanceof BudgetExceededError) return;
    console.warn('⚠️ [Storefront] checkout draft delete failed:', err.message);
  }
}

// ─── Catalog browsing (paged) ─────────────────────────────────────────────────

const CATALOG_TEXT = '🛍 *محصولات*\n\nیک دسته را انتخاب کنید:';

function catalogKeyboard(entries: CatalogEntry[], page: number) {
  return buildPagedKeyboard(entries, page, (e) => Markup.button.callback(e.label, e.callback, e.style), 'cust_catalog_page_', HOME_BTN());
}

const homeKb = () => Markup.inlineKeyboard([[HOME_BTN()]]);

// ─── Product screen (shared by catalog pick, renew button and «back» from the code entry) ────

/** A product was picked: answer the callback, then the waitlist (unavailable) or the product screen. */
async function openProduct(ctx: StoreContext, product: CustomerProduct) {
  await ctx.answerCallbackQuery();
  await showProduct(ctx, product);
}

/** «🔙 بازگشت» target of a product screen: its group's table when the group has several options, else the categories. */
async function productBackTarget(ctx: StoreContext, product: CustomerProduct): Promise<string> {
  if (product.group_id != null) {
    const { options } = await ctx.app.db.getGroupWithOptions(product.group_id);
    if (options.length > 1) return 'cust_grp_' + product.group_id;
  }
  return 'cust_catalog_page_0';
}

async function showProduct(ctx: StoreContext, product: CustomerProduct, prefix = '') {
  // A fresh product selection supersedes any half-finished discount-code entry.
  ctx.session.awaitingDiscountCodeFor = null;
  const back = Markup.button.callback('🔙 بازگشت', await productBackTarget(ctx, product));

  if (product.is_available === 0) {
    await showScreen(ctx,
      prefix + '⛔️ «' + product.name + '» فعلاً ناموجود است.\n\n' +
      'می‌توانید عضو لیست انتظار شوید تا به‌محض موجود شدن خبرتان کنیم.',
      Markup.inlineKeyboard([
        [Markup.button.callback('🔔 موجود شد خبرم کن', 'waitlist_join_' + product.id, 'primary')],
        [back], [HOME_BTN()],
      ]),
    );
    return;
  }

  // round 9: warranty options (none = the product screen is exactly as before)
  const { options, selected } = await warrantySelection(ctx, product);
  const priced = pricedProduct(product, selected);
  const makeHead = () => {
    const head = new RichText();
    if (prefix) head.add(prefix);
    head.add('📦 ').add(product.name, { bold: true }).add('\n');
    const prices = priceLines(priced);
    // the normal price is struck through (an entity, so no Markdown escaping is involved)
    const strike = priceStrikeEntity(priced, prices, head.text.length);
    if (strike) head.entities.push(strike);
    head.add(prices);
    if (product.duration_days) head.add('\n⏱ مدت: ' + product.duration_days + ' روز');
    if (options.length) {
      head.add('\n🛡 ' + (selected ? warrantyTitle(selected.days) + ' — ' + warrantyLine(selected.days) : WARRANTY_NONE_TITLE + ' — ' + WARRANTY_NONE_LINE));
      head.add('\n' + WARRANTY_GUIDE);
    } else if (product.warranty_days) head.add('\n🛡 گارانتی: ' + product.warranty_days + ' روز');
    return head.add('\n\n');
  };
  let body = withTerms(makeHead(), product, '');
  if (product.photo_file_id && body.text.length > CAPTION_LIMIT) {
    // a caption holds ≤ 1024 characters: the terms are shown at the agree step instead
    const head = makeHead();
    body = { text: head.text + '📜 شرایط در مرحله‌ی بعد نمایش داده می‌شود.', entities: head.entities };
  }
  await showScreen(ctx, body.text, {
    entities: body.entities,
    ...(product.photo_file_id ? { photo: product.photo_file_id } : {}),
    ...Markup.inlineKeyboard([
      ...warrantyRows(product, options, selected),
      [Markup.button.callback('🎟 کد تخفیف دارم', 'cust_disc_enter_' + product.id, 'primary')],
      [Markup.button.callback(options.length ? '💳 پرداخت کارت به کارت — ' + formatPrice(priced.price) + ' تومان' : '💳 پرداخت کارت به کارت', 'ui_pay_' + product.id, 'success')],
      [back], [HOME_BTN()],
    ]),
  });
}

/**
 * The warranty options of a product and the one currently chosen. The choice lives in the session but is re-validated
 * against the DB every time: an option that was removed, or belongs to another product, falls back to the default
 * (the recommended option, else «بدون گارانتی»). A product without options → { options: [], selected: null }.
 */
export async function warrantySelection(ctx: StoreContext, product: CustomerProduct): Promise<{ options: WarrantyOption[]; selected: WarrantyOption | null }> {
  const options = sortWarranties(await ctx.app.db.getWarranties(product.id));
  if (options.length === 0) return { options, selected: null };
  const sel = ctx.session?.warrantySel;
  if (sel && sel.productId === product.id) {
    if (sel.id === null) return { options, selected: null };
    const found = findWarranty(options, product.id, sel.id);
    if (found) return { options, selected: found };
  }
  const def = defaultWarrantyId(options);
  return { options, selected: def === null ? null : options.find((o) => o.id === def) ?? null };
}

/** «◉ ۳۰ روز گارانتی  |  ۲٬۴۹۰٬۰۰۰ ت ⭐»: one row per option, «بدون گارانتی» (the product's price) first */
function warrantyRows(product: CustomerProduct, options: WarrantyOption[], selected: WarrantyOption | null) {
  if (options.length === 0) return [];
  const mark = (on: boolean) => (on ? '◉ ' : '○ ');
  return [
    [Markup.button.callback(mark(!selected) + WARRANTY_NONE_TITLE + '  |  ' + formatPrice(product.price) + ' ت', 'cwar_sel_' + product.id + '_0', !selected ? 'primary' : undefined)],
    ...options.map((o) => [Markup.button.callback(
      mark(selected?.id === o.id) + warrantyTitle(o.days) + '  |  ' + formatPrice(o.price) + ' ت' + (o.is_recommended === 1 ? ' ⭐ پیشنهادی' : ''),
      'cwar_sel_' + product.id + '_' + o.id, selected?.id === o.id ? 'primary' : undefined)]),
  ];
}

const CAPTION_LIMIT = 1024;

/** head + «📜 شرایط و قوانین:» + the admin's terms (with its own entities) + footer — one message, no parse_mode. */
function withTerms(head: RichText, product: CustomerProduct, footer: string) {
  if (!product.terms_text) return { text: head.text + '📜 این محصول شرایط خاصی ندارد.' + footer, entities: head.entities };
  head.add('📜 شرایط و قوانین:', { bold: true }).add('\n');
  const r = withHeader(head.text, head.entities, product.terms_text, product.terms_entities);
  return { text: r.text + footer, entities: r.entities };
}

// ─── "My Subscriptions" view ─────────────────────────────────────────────────

export function subscriptionCardText(order: Order): string {
  const now = Date.now();
  const lines = ['📦 *' + escapeMarkdown(order.product_name) + '*'];

  lines.push('📅 تاریخ تحویل: ' + formatJalaliDate(order.delivered_at!));

  const deliveredMs = parseLocalDateTime(order.delivered_at!);
  if (deliveredMs !== null) {
    lines.push('⏳ ' + Math.max(0, Math.floor((now - deliveredMs) / MS_PER_DAY)) + ' روز از تحویل گذشته');
  }

  if (order.expires_at) {
    const expiresMs = parseLocalDateTime(order.expires_at);
    const daysLeft = expiresMs === null ? null : Math.ceil((expiresMs - now) / MS_PER_DAY);
    if (daysLeft !== null && daysLeft > 0) {
      lines.push('⏱ ' + daysLeft + ' روز از اشتراک باقی مانده (تا ' + formatJalaliDate(order.expires_at) + ')');
    } else {
      lines.push('⛔️ اشتراک منقضی شده (' + formatJalaliDate(order.expires_at) + ')');
    }
  } else {
    lines.push('⏱ این محصول اشتراک زمان‌دار ندارد');
  }

  if (order.warranty_expires_at) {
    lines.push(isWarrantyActive(order)
      ? '🛡 گارانتی: فعال تا ' + formatJalaliDate(order.warranty_expires_at)
      : '🛡 گارانتی: منقضی شده');
  } else {
    lines.push('🛡 گارانتی: ندارد');
  }

  return lines.join('\n');
}

function isWarrantyActive(order: Order): boolean {
  if (!order.warranty_expires_at) return false;
  const ms = parseLocalDateTime(order.warranty_expires_at);
  return ms !== null && ms > Date.now();
}

// ─── Agree step (shared by "no code" and "code applied" paths) ───────────────

export const AGREE_BUTTON = '✅ همه موارد بالا را خواندم و می‌پذیرم';

async function showAgreeScreen(ctx: StoreContext, product: CustomerProduct, finalPrice: number, discountCodeId: number | null, prefix = '', warranty: WarrantyOption | null = null) {
  ctx.session.pendingPurchase = {
    productId: product.id,
    productName: product.name,
    price: finalPrice,
    discountCodeId,
    basePrice: product.price,
    ...(warranty ? { warrantyId: warranty.id, warrantyDays: warranty.days, warrantyPrice: warranty.price } : {}),
  };

  const head = new RichText();
  if (prefix) head.add(prefix);
  head.add('📦 ').add(product.name, { bold: true }).add('\n');
  if (discountCodeId) {
    head.add('💰 قیمت با تخفیف: ').add(formatPrice(finalPrice) + ' تومان', { bold: true })
      .add(' (قیمت اصلی: ' + formatPrice(warranty ? warranty.price : hasCompareAt(product) ? product.compare_at_price! : product.price) + ' تومان)');
  } else {
    head.add('💰 قیمت: ' + formatPrice(finalPrice) + ' تومان');
  }
  if (warranty) head.add('\n🛡 ' + warrantyTitle(warranty.days) + ' — ' + warrantyLine(warranty.days));
  head.add('\n\n');
  const body = withTerms(head, product, '\n\nآیا با شرایط بالا موافقید؟');
  await showScreen(ctx, body.text, {
    entities: body.entities,
    ...Markup.inlineKeyboard([
      [Markup.button.callback(AGREE_BUTTON, 'cust_agree_' + product.id, 'success')],
      [Markup.button.callback('❌ انصراف', 'cust_decline_' + product.id, 'danger')],
      [HOME_BTN()],
    ]),
  });
}

/** best-effort: the previous screen keeps no live buttons once a typed answer starts a new screen */
async function dropScreenKeyboard(ctx: StoreContext): Promise<void> {
  const id = ctx.session.screenMsgId;
  if (id == null || !ctx.chat) return;
  try {
    await ctx.api.editMessageReplyMarkup(ctx.chat.id, id, { reply_markup: { inline_keyboard: [] } });
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
  }
}

async function showShop(ctx: StoreContext, page = 0) {
  const entries = await loadCatalogEntries(ctx.app);
  if (entries.length === 0) {
    await showScreen(ctx, '😔 فعلاً محصولی در فروشگاه موجود نیست.', homeKb());
    return;
  }
  await showScreen(ctx, CATALOG_TEXT, { parse_mode: 'Markdown', ...catalogKeyboard(entries, page) });
}

const SUBS_PAGE_SIZE = 8;

async function showMySubs(ctx: StoreContext, page = 0) {
  const { inProgress, rejected, delivered: orders } = await ctx.app.db.getCustomerOrderOverview(ctx.from!.id);
  if (inProgress.length === 0 && rejected.length === 0 && orders.length === 0) {
    await showScreen(ctx, '😔 شما هنوز سفارش تحویل‌شده‌ای ندارید.\n\nبعد از تحویل اولین سفارش، وضعیت اشتراک و گارانتی آن اینجا نمایش داده می‌شود.', homeKb());
    return;
  }

  let text = '📋 *اشتراک‌های من*';
  const rows: InlineButton[][] = [];
  if (inProgress.length || rejected.length) {
    const lines = ['', '🧾 سفارش‌های در جریان:', ''];
    for (const o of inProgress) {
      lines.push(o.status === 'pending'
        ? '⏳ «' + escapeMarkdown(o.product_name) + '» — رسید شما در صف بررسی است (ثبت: ' + formatJalaliDate(o.created_at) + ').'
        : '🔄 «' + escapeMarkdown(o.product_name) + '» — پرداخت تأیید شد؛ در حال آماده‌سازی (حداکثر ۲۴ ساعت).');
    }
    for (const o of rejected) {
      lines.push('❌ «' + escapeMarkdown(o.product_name) + '» — رسید تأیید نشد. دلیل: ' + escapeMarkdown(o.reject_reason || 'نامشخص'));
    }
    text += '\n' + lines.join('\n');
  }

  // one button per delivered order, newest first (the query is ordered by delivery date)
  const pages = Math.max(1, Math.ceil(orders.length / SUBS_PAGE_SIZE));
  const p = Math.min(Math.max(0, page), pages - 1);
  for (const o of orders.slice(p * SUBS_PAGE_SIZE, (p + 1) * SUBS_PAGE_SIZE)) {
    rows.push([Markup.button.callback('📦 ' + o.product_name, 'ui_sub_' + o.id, 'primary')]);
  }
  if (pages > 1) {
    const nav: InlineButton[] = [];
    if (p > 0) nav.push(Markup.button.callback('▶️ قبلی', 'ui_subs_' + (p - 1)));
    if (p < pages - 1) nav.push(Markup.button.callback('بیشتر ◀️', 'ui_subs_' + (p + 1)));
    rows.push(nav);
  }

  // «📸 ارسال مجدد رسید» only where it can work: active + available product, and not a reused receipt
  if (rejected.length) {
    const products = await ctx.app.db.getAllActiveCustomerProducts();
    let n = 0;
    for (const o of rejected) {
      const prod = products.find((x) => x.id === o.customer_product_id);
      if (prod && prod.is_available !== 0 && o.reject_reason !== DUPLICATE_REASON_TEXT) {
        rows.push([Markup.button.callback('📸 ارسال مجدد رسید (#' + o.id + ')', 'reupload_' + o.id)]);
        if (++n === 3) break;
      }
    }
  }
  rows.push([HOME_BTN()]);
  await showScreen(ctx, text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
}

/** One delivered order: its card with the usual actions (warranty, renew, account info). */
async function showSubDetail(ctx: StoreContext, orderId: number) {
  const order = await ctx.app.db.getOrderById(orderId);
  // callback data is forgeable → ownership + state re-check
  if (!order || order.customer_telegram_id !== ctx.from?.id || order.status !== 'delivered' || !order.delivered_at) {
    await ctx.answerCallbackQuery('❌ سفارش یافت نشد.');
    return;
  }
  await ctx.answerCallbackQuery();
  const buttons: InlineButton[] = [];
  if (isWarrantyActive(order)) buttons.push(Markup.button.callback('🛠 مشکل دارم', 'warranty_claim_' + order.id, 'primary'));
  buttons.push(Markup.button.callback('🔄 تمدید / خرید مجدد', 'renew_' + order.customer_product_id, 'primary'));
  const rows = [buttons];
  // delivered orders whose accounts are stored (supplier / stock / manual text) get «🔑 نمایش اطلاعات اکانت»
  const viewable = await ctx.app.raw.prepare(
    "SELECT 1 AS x FROM order_deliveries d WHERE d.order_id = ? AND d.sent_ok = 1 LIMIT 1",
  ).bind(order.id).first();
  if (viewable) rows.push([Markup.button.callback('🔑 نمایش اطلاعات اکانت', 'acct_show_' + order.id, 'primary')]);
  rows.push([Markup.button.callback('🔙 بازگشت', 'ui_menu_subs')]);
  rows.push([HOME_BTN()]);
  await showScreen(ctx, subscriptionCardText(order), { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
}

export function registerStorefrontHandler(bot: Bot<StoreContext>) {
  const isAdmin = (ctx: StoreContext) => isAdminId(ctx.app.cfg, ctx.from?.id);

  // ── Entry point: "🛍 لیست محصولات" persistent button ────────────────────────
  bot.hears(STOREFRONT_LABEL, async (ctx) => {
    await ensureUiV2(ctx);
    await showShop(ctx);
  });
  bot.command('products', async (ctx) => {
    await ensureUiV2(ctx);
    await showShop(ctx);
  });
  bot.callbackQuery('ui_menu_shop', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showShop(ctx);
  });
  bot.callbackQuery('ui_menu_home', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showMainMenu(ctx);
  });
  bot.callbackQuery('ui_menu_subs', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showMySubs(ctx);
  });
  bot.callbackQuery(/^ui_subs_(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await showMySubs(ctx, parseInt(ctx.match![1], 10));
  });
  bot.callbackQuery(/^ui_sub_(\d+)$/, (ctx) => showSubDetail(ctx, parseInt(ctx.match![1], 10)));

  // ── Entry point: "📋 اشتراک‌های من" persistent button ───────────────────────
  bot.hears(MY_SUBS_LABEL, async (ctx) => {
    await ensureUiV2(ctx);
    await showMySubs(ctx);
  });

  // ── Warranty claim ("🛠 مشکل دارم") — only while the warranty is active ─────
  bot.callbackQuery(/^warranty_claim_(\d+)$/, async (ctx) => {
    const order = await ctx.app.db.getOrderById(parseInt(ctx.match![1], 10));
    // Callback data is forgeable, so re-check ownership + warranty window.
    if (!order || order.customer_telegram_id !== ctx.from.id) {
      await ctx.answerCallbackQuery('❌ سفارش یافت نشد.');
      return;
    }
    if (!isWarrantyActive(order)) {
      await ctx.answerCallbackQuery({ text: '⛔️ گارانتی این سفارش به پایان رسیده است.', show_alert: true });
      return;
    }

    // Once-per-day guard so the button can't spam the admins.
    const lastClaimMs = order.last_warranty_claim_at ? parseLocalDateTime(order.last_warranty_claim_at) : null;
    if (lastClaimMs !== null && Date.now() - lastClaimMs < MS_PER_DAY) {
      await ctx.answerCallbackQuery({ text: 'ℹ️ درخواست شما قبلاً ثبت شده و در حال پیگیری است. (حداکثر یک درخواست در روز)', show_alert: true });
      return;
    }

    const adminMsg =
      '🛠 <b>درخواست گارانتی جدید</b>\n\n' +
      customerRefHtml({ id: ctx.from.id, name: ctx.from.first_name || 'مشتری', username: ctx.from.username }) + '\n' +
      '📦 محصول: ' + escapeHtml(order.product_name) + ' (سفارش #' + order.id + ')\n' +
      '📅 تاریخ تحویل: ' + formatJalaliDate(order.delivered_at!) + '\n' +
      '🛡 گارانتی تا: ' + formatJalaliDate(order.warranty_expires_at!);

    const delivered = await sendToAdmins(ctx.app, adminMsg, [customerContactRow(ctx.from.id, ctx.from.username, order.id)]);

    // No admin got it → don't start the once-a-day lock and don't claim success; the customer may retry.
    if (delivered === 0) {
      await ctx.answerCallbackQuery({ text: '❌ ثبت درخواست ناموفق بود. لطفاً کمی بعد دوباره تلاش کنید.', show_alert: true });
      return;
    }

    try {
      await ctx.app.db.setWarrantyClaimNow(order.id);
    } catch (err: any) {
      console.error('❌ [Storefront] setWarrantyClaimNow failed:', err.message);
    }

    await ctx.answerCallbackQuery('✅ درخواست ثبت شد.');
    await ctx.reply('✅ درخواست گارانتی شما برای «' + order.product_name + '» ثبت و به ادمین اطلاع داده شد. به‌زودی با شما تماس گرفته می‌شود.');
  });

  // ── Renew ("🔄 تمدید / خرید مجدد") — restarts the purchase flow ─────────────
  bot.callbackQuery(/^renew_(\d+)$/, async (ctx) => {
    const product = await ctx.app.db.getCustomerProductById(parseInt(ctx.match![1], 10));
    if (!product || !product.is_active) {
      await ctx.answerCallbackQuery({ text: '❌ این محصول در حال حاضر موجود نیست. با پشتیبانی تماس بگیرید.', show_alert: true });
      return;
    }
    if (product.is_available === 0) {
      await ctx.answerCallbackQuery({ text: '⛔️ این محصول فعلاً ناموجود است.', show_alert: true });
      return;
    }

    await ctx.answerCallbackQuery();
    await ctx.reply(RENEWAL_NOTE);
    await showProduct(ctx, product);
  });

  // ── Catalog pagination ──────────────────────────────────────────────────────
  // Also the «🔙 بازگشت» target of a group's table and of a product screen.
  bot.callbackQuery(/^cust_catalog_page_(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await showShop(ctx, parseInt(ctx.match![1], 10));
  });

  // ── Group selected (SUPPLIER_PLAN.md §3.1): one option → same as cust_prod; several → the price table ──
  bot.callbackQuery(/^cust_grp_(\d+)$/, async (ctx) => {
    const { group, options } = await ctx.app.db.getGroupWithOptions(parseInt(ctx.match![1], 10));
    if (!group || options.length === 0) {
      await ctx.answerCallbackQuery('❌ این محصول دیگر موجود نیست.');
      return;
    }
    if (options.length === 1) {
      await openProduct(ctx, options[0]);
      return;
    }

    await ctx.answerCallbackQuery();
    // two buttons per row, both opening the same product: its label and its price
    const rows = sortOptions(options).map((p) => {
      const l = optionRowLabels(p);
      const style = p.is_available === 0 ? 'danger' : 'success';
      // name too long for half a row → one full-width «label | price» button instead of a truncated pair
      if (!optionRowIsSplit(p)) return [Markup.button.callback(optionButtonLabel(p), 'cust_prod_' + p.id, style)];
      return [Markup.button.callback(l.name, 'cust_prod_' + p.id, style), Markup.button.callback(l.price, 'cust_prod_' + p.id, style)];
    });
    rows.push([Markup.button.callback('🔙 بازگشت', 'cust_catalog_page_0')]);
    rows.push([HOME_BTN()]);
    await showScreen(ctx, groupHeaderText(group.name), { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
  });

  // old catalog messages still carry «❌ بستن»
  bot.callbackQuery('cust_catalog_close', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showMainMenu(ctx);
  });

  // ── Product selected → ask whether the customer has a discount code ────────
  bot.callbackQuery(/^cust_prod_(\d+)$/, async (ctx) => {
    const product = await ctx.app.db.getCustomerProductById(parseInt(ctx.match![1], 10));
    // Product may have been deactivated after this keyboard was sent.
    if (!product || !product.is_active) {
      await ctx.answerCallbackQuery('❌ این محصول دیگر موجود نیست.');
      return;
    }
    await openProduct(ctx, product);
  });

  // ── «🔔 موجود شد خبرم کن» ───────────────────────────────────────────────────
  bot.callbackQuery(/^waitlist_join_(\d+)$/, async (ctx) => {
    const product = await ctx.app.db.getCustomerProductById(parseInt(ctx.match![1], 10));
    if (!product || !product.is_active) {
      await ctx.answerCallbackQuery('❌ این محصول دیگر موجود نیست.');
      return;
    }
    if (product.is_available !== 0) {
      await ctx.answerCallbackQuery('✅ این محصول الان موجود است. از «🛍 لیست محصولات» می‌توانید بخرید.');
      return;
    }
    if (await ctx.app.db.addToWaitlist(product.id, ctx.from.id)) {
      await ctx.answerCallbackQuery('✅ ثبت شد');
      await showScreen(ctx, '🔔 ثبت شد. به‌محض موجود شدن «' + product.name + '» خبرتان می‌کنیم.', homeKb());
    } else {
      await ctx.answerCallbackQuery('ℹ️ قبلاً ثبت شده‌اید.');
    }
  });

  // ── Warranty choice on the product screen (round 9): never trusts the id — it must belong to this product ──
  bot.callbackQuery(/^cwar_sel_(\d+)_(\d+)$/, async (ctx) => {
    const product = await ctx.app.db.getCustomerProductById(parseInt(ctx.match![1], 10));
    if (!product || !product.is_active) {
      await ctx.answerCallbackQuery('❌ این محصول دیگر موجود نیست.');
      return;
    }
    const wid = parseInt(ctx.match![2], 10);
    const options = await ctx.app.db.getWarranties(product.id);
    if (wid !== 0 && !findWarranty(options, product.id, wid)) {
      await ctx.answerCallbackQuery('⚠️ این گزینه دیگر موجود نیست.');
      ctx.session.warrantySel = null;
      await showProduct(ctx, product);
      return;
    }
    ctx.session.warrantySel = { productId: product.id, id: wid === 0 ? null : wid };
    ctx.session.pendingPurchase = null;
    await ctx.answerCallbackQuery();
    await showProduct(ctx, product);
  });

  // ── Pay without a code → straight to the agree step at the original price ─
  // (cust_disc_skip_ is the old «ندارم» button of pre-UI messages)
  bot.callbackQuery(/^(ui_pay|cust_disc_skip)_(\d+)$/, async (ctx) => {
    const product = await ctx.app.db.getCustomerProductById(parseInt(ctx.match![2], 10));
    if (!product || !product.is_active) {
      await ctx.answerCallbackQuery('❌ این محصول دیگر موجود نیست.');
      await showScreen(ctx, '❌ این محصول دیگر موجود نیست.', homeKb());
      return;
    }
    if (product.is_available === 0) {
      await ctx.answerCallbackQuery('⛔️ این محصول فعلاً ناموجود است.');
      await showScreen(ctx, '⛔️ این محصول فعلاً ناموجود است.', homeKb());
      return;
    }

    ctx.session.awaitingDiscountCodeFor = null;

    await ctx.answerCallbackQuery();
    // an old pre-UI discount question is not the current screen: close it as it always was
    const pressed = ctx.callbackQuery.message?.message_id;
    if (ctx.match![1] === 'cust_disc_skip' && pressed !== ctx.session.screenMsgId) {
      await ctx.editMessageText('➡️ بدون کد تخفیف ادامه داده شد.').catch(() => {});
    }
    const { selected } = await warrantySelection(ctx, product);
    await showAgreeScreen(ctx, product, unitPrice(product, selected), null, '', selected);
  });

  // ── Has a discount code → expect the code text next ─────────────────────────
  bot.callbackQuery(/^cust_disc_enter_(\d+)$/, async (ctx) => {
    const product = await ctx.app.db.getCustomerProductById(parseInt(ctx.match![1], 10));
    if (!product || !product.is_active) {
      await ctx.answerCallbackQuery('❌ این محصول دیگر موجود نیست.');
      await showScreen(ctx, '❌ این محصول دیگر موجود نیست.', homeKb());
      return;
    }
    if (product.is_available === 0) {
      await ctx.answerCallbackQuery('⛔️ این محصول فعلاً ناموجود است.');
      await showScreen(ctx, '⛔️ این محصول فعلاً ناموجود است.', homeKb());
      return;
    }

    ctx.session.awaitingDiscountCodeFor = product.id;

    await ctx.answerCallbackQuery();
    await showScreen(ctx, '🎟 لطفاً کد تخفیف را تایپ کنید:',
      Markup.inlineKeyboard([[Markup.button.callback('🔙 بازگشت', 'cust_prod_' + product.id)]]));
  });

  // ── Discount-code text step — must run before the receipt nudge / catch-all ─
  bot.on('message:text', async (ctx, next) => {
    const productId = ctx.session?.awaitingDiscountCodeFor;
    if (!productId) return next();

    const product = await ctx.app.db.getCustomerProductById(productId);
    if (!product || !product.is_active) {
      ctx.session.awaitingDiscountCodeFor = null;
      await ctx.reply('❌ این محصول دیگر موجود نیست.');
      return;
    }
    if (product.is_available === 0) {
      ctx.session.awaitingDiscountCodeFor = null;
      await ctx.reply('⛔️ این محصول فعلاً ناموجود است.');
      return;
    }

    // the code works on the total the customer sees: the chosen warranty option's full price, else the product's own
    const { selected } = await warrantySelection(ctx, product);
    const priced = pricedProduct(product, selected);
    const result = await validateDiscountCode(ctx.app, ctx.message.text, priced, ctx.from.id);
    if (!result.ok) {
      await dropScreenKeyboard(ctx);
      await showScreen(ctx,
        discountErrorText(result) + '\n\nمی‌توانید دوباره تلاش کنید، یا بدون کد ادامه دهید.',
        Markup.inlineKeyboard([
          [Markup.button.callback('💳 پرداخت بدون کد', 'ui_pay_' + productId, 'success')],
          [HOME_BTN()],
        ]),
      );
      return;
    }

    ctx.session.awaitingDiscountCodeFor = null;
    const finalPrice = priceWithCode(priced, result.discountCode);
    await dropScreenKeyboard(ctx);
    if (finalPrice >= priced.price) {
      // the sale already beats the code: go on without it, so the customer's one use is not spent
      await showAgreeScreen(ctx, product, priced.price, null, 'ℹ️ تخفیف جشنواره‌ی این محصول از کد شما بیشتر است؛ با قیمت جشنواره ادامه می‌دهیم و کدتان مصرف نمی‌شود.\n\n', selected);
      return;
    }
    await showAgreeScreen(ctx, product, finalPrice, result.discountCode.id, '✅ کد تخفیف اعمال شد!\n\n', selected);
  });

  // ── Agree → expect a receipt next ───────────────────────────────────────────
  bot.callbackQuery(/^cust_agree_(\d+)$/, async (ctx) => {
    const product = await ctx.app.db.getCustomerProductById(parseInt(ctx.match![1], 10));
    if (!product || !product.is_active) {
      await ctx.answerCallbackQuery('❌ این محصول دیگر موجود نیست.');
      await showScreen(ctx, '❌ این محصول دیگر موجود نیست.', homeKb());
      return;
    }
    if (product.is_available === 0) {
      await ctx.answerCallbackQuery('⛔️ این محصول فعلاً ناموجود است.');
      await showScreen(ctx, '⛔️ این محصول فعلاً ناموجود است.', homeKb());
      return;
    }

    const pending = ctx.session?.pendingPurchase;
    const usePending = pending && pending.productId === product.id;
    // a scheduled sale started or ended since the agree screen: never lock in the stale price
    if (usePending && pending.basePrice !== product.price) {
      ctx.session.pendingPurchase = null;
      await ctx.answerCallbackQuery();
      await showProduct(ctx, product, '⚠️ قیمت این محصول تغییر کرده است؛ لطفاً دوباره بررسی کنید.\n\n');
      return;
    }

    // the warranty of the agree screen must still exist with the same price (the owner may have changed it meanwhile)
    let warranty: WarrantyOption | undefined;
    if (usePending && pending.warrantyId) {
      warranty = findWarranty(await ctx.app.db.getWarranties(product.id), product.id, pending.warrantyId);
      if (!warranty || warranty.price !== pending.warrantyPrice) {
        ctx.session.pendingPurchase = null;
        await ctx.answerCallbackQuery();
        await showProduct(ctx, product, '⚠️ گزینه‌های گارانتی این محصول تغییر کرده است؛ لطفاً دوباره انتخاب کنید.\n\n');
        return;
      }
    }
    ctx.session.awaitingReceiptFor = {
      productId: product.id,
      productName: product.name,
      price: usePending ? pending.price : product.price,
      discountCodeId: usePending ? pending.discountCodeId : null,
      basePrice: product.price,
      createdAt: ctx.app.apps.now().getTime(),
      termsAcceptedAt: tehranDateTime(ctx.app.apps.now()),
      ...(warranty ? { warrantyId: warranty.id, warrantyDays: warranty.days, warrantyPrice: warranty.price } : {}),
    };
    ctx.session.pendingPurchase = null;

    // abandoned-cart reminder (§4): remember the draft; a failure never blocks the card details
    try {
      await ctx.app.db.upsertCheckoutDraft({
        customerId: ctx.from.id, productId: product.id, productName: product.name,
        price: ctx.session.awaitingReceiptFor.price, createdAt: tehranDateTime(ctx.app.apps.now()),
      });
    } catch (err: any) {
      if (err instanceof BudgetExceededError) throw err;
      console.warn('⚠️ [Storefront] checkout draft upsert failed:', err.message);
    }

    await ctx.answerCallbackQuery();

    const settings = await ctx.app.db.getStoreSettings();
    const receiptMsg = settings
      ? '✅ عالی!\n\n' +
        '💳 مبلغ را به شماره کارت زیر واریز کنید:\n' +
        '`' + formatCardNumber(settings.card_number) + '`\n' +
        '👤 به نام: ' + escapeMarkdown(settings.card_holder_name) + '\n\n' +
        '📸 سپس عکس یا فایل رسید پرداخت را ارسال کنید.'
      : '✅ عالی!\n\n📸 لطفاً عکس یا فایل رسید پرداخت را ارسال کنید.';

    await showScreen(ctx, receiptMsg, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.callback('❌ انصراف', 'cust_decline_' + product.id, 'danger')]]),
    });
  });

  bot.callbackQuery(/^cust_decline_(\d+)$/, async (ctx) => {
    ctx.session.pendingPurchase = null;
    ctx.session.awaitingDiscountCodeFor = null;
    await dropCheckoutDraft(ctx, ctx.from?.id);
    await ctx.answerCallbackQuery('خرید لغو شد.');
    await showMainMenu(ctx, '❌ خرید لغو شد.\n\n');
  });

  // ── Receipt-step text nudge ─────────────────────────────────────────────────
  bot.on('message:text', async (ctx, next) => {
    if (!(await receiptDraft(ctx))) return next();
    await ctx.reply('⚠️ لطفاً عکس یا فایل رسید پرداخت را ارسال کنید، نه متن.');
  });

  // ── Receipt received → create order, forward to admins ─────────────────────
  bot.on(['message:photo', 'message:document'], async (ctx, next) => {
    const hadDraft = !!ctx.session?.awaitingReceiptFor;
    const pending = await receiptDraft(ctx);
    if (!pending) {
      if (!hadDraft) return next();
      await ctx.reply('⌛️ مهلت ارسال رسید برای این خرید تمام شده است. لطفاً دوباره از «' + STOREFRONT_LABEL + '» محصول را انتخاب کنید.');
      return;
    }
    const product = await ctx.app.db.getCustomerProductById(pending.productId);
    if (!product || !product.is_active) {
      ctx.session.awaitingReceiptFor = null;
      await ctx.reply('❌ این محصول دیگر موجود نیست و رسید ثبت نشد. لطفاً با پشتیبانی تماس بگیرید.');
      return;
    }

    let receiptFileId: string;
    let receiptUniqueId: string | null;
    let receiptType: 'photo' | 'document';
    if (ctx.message.photo?.length) {
      receiptType = 'photo';
      const largest = ctx.message.photo[ctx.message.photo.length - 1]; // largest size
      receiptFileId = largest.file_id;
      receiptUniqueId = largest.file_unique_id ?? null;
    } else if (ctx.message.document) {
      receiptType = 'document';
      receiptFileId = ctx.message.document.file_id;
      receiptUniqueId = ctx.message.document.file_unique_id ?? null;
    } else {
      return next();
    }

    // The same receipt file used before? Only a warning for the admin — never an automatic rejection.
    let duplicateOf: { id: number; status: string; customerId: number } | null = null;
    if (receiptUniqueId) {
      try {
        const dup = await ctx.app.db.findOrderByReceiptUniqueId(receiptUniqueId);
        if (dup) duplicateOf = { id: dup.id, status: dup.status, customerId: dup.customer_telegram_id };
      } catch (err: any) {
        console.error('❌ [Storefront] duplicate-receipt lookup failed:', err.message);
      }
    }

    const { productId, productName, price, discountCodeId, warrantyDays, warrantyPrice } = pending;
    let orderId: number;
    try {
      // keep the customer's @username current: admins see it on the receipt and the contact buttons (SUPPLIER_PLAN.md §2.3)
      await ctx.app.db.upsertCustomer({
        telegramId: ctx.from.id,
        displayName: ctx.from.first_name || ctx.from.username || String(ctx.from.id),
        username: ctx.from.username ?? null,
      });
      const result = await ctx.app.db.createOrder({
        customerTelegramId: ctx.from.id,
        customerProductId: productId,
        productName, price, receiptFileId, receiptType, discountCodeId, receiptUniqueId,
        customerUsername: ctx.from.username ?? null,
        // the «✅ … می‌پذیرم» press that opened this receipt step (older drafts have none)
        termsAcceptedAt: pending.termsAcceptedAt ?? null,
        warrantyDays: warrantyDays ?? null, warrantyPrice: warrantyPrice ?? null,
      });
      orderId = result.lastInsertRowid;
      await dropCheckoutDraft(ctx, ctx.from.id);
    } catch (err: any) {
      console.error('❌ [Storefront] createOrder failed:', err.message);
      await ctx.reply('❌ خطا در ثبت سفارش. لطفاً دوباره تلاش کنید.');
      return;
    }

    let history: number | null = null;
    try {
      history = (await getCustomerSummary(ctx.app, ctx.from.id)).purchases;
    } catch (err: any) {
      console.warn('⚠️ [Storefront] customer history lookup failed:', err.message);
    }
    const caption = buildReceiptCaption({
      customer: {
        id: ctx.from.id,
        firstName: ctx.from.first_name || 'مشتری',
        username: ctx.from.username || null,
      },
      order: { productName, price, warrantyDays: warrantyDays ?? null },
      termsAcceptedAt: pending.termsAcceptedAt ?? null,
      duplicateOf,
      history,
      priceNow: pending.basePrice != null && pending.basePrice !== product.price ? product.price : null,
    });
    const delivery = await deliverReceiptToAdmins({
      api: ctx.api,
      adminIds: ctx.app.cfg.adminIds,
      sourceChatId: ctx.chat.id,
      sourceMessageId: ctx.message.message_id,
      orderId,
      caption,
    });

    for (const failure of delivery.failures) {
      console.warn(
        '⚠️ [Storefront] Receipt delivery to admin ' + failure.adminId +
        ' failed (' + (failure.errorCode ?? 'unknown') + '): ' + failure.description,
      );
    }

    if (delivery.successfulAdminIds.length === 0) {
      let rollback;
      try {
        rollback = await ctx.app.db.deletePendingOrder(orderId);
      } catch (err: any) {
        console.error('❌ [Storefront] CRITICAL: receipt order #' + orderId + ' notification and rollback both failed:', err.message);
      }

      if (rollback?.changes === 1) {
        await ctx.reply('❌ رسید شما برای ادمین ارسال نشد و سفارش ثبت نهایی نشد. لطفاً کمی بعد همان رسید را دوباره ارسال کنید.');
        return;
      }

      ctx.session.awaitingReceiptFor = null;
      console.error('❌ [Storefront] CRITICAL: pending receipt order #' + orderId + ' could not be rolled back.');
      await ctx.reply('⚠️ رسید شما ذخیره شد اما ارسال آن به ادمین با مشکل مواجه شد. لطفاً سفارش #' + orderId + ' را با پشتیبانی پیگیری کنید و فعلاً رسید را دوباره نفرستید.');
      return;
    }

    ctx.session.awaitingReceiptFor = null;
    await ctx.reply('✅ رسید شما دریافت شد و برای بررسی به مدیر ارسال شد. لطفاً منتظر تایید بمانید.', homeKb());
    console.log(
      '🧾 [Storefront] New order #' + orderId + ' pending — customer ' + ctx.from.id +
      ', delivered to ' + delivery.successfulAdminIds.length + ' admin(s).',
    );
  });

  // ── Catch-all for ordinary customers ────────────────────────────────────────
  bot.on('message', async (ctx, next) => {
    if (isAdmin(ctx)) return next();

    if (await receiptDraft(ctx)) {
      await ctx.reply('⚠️ لطفاً عکس یا فایل رسید پرداخت را ارسال کنید (نه نوع دیگری از پیام).');
      return;
    }

    await ctx.reply('🤖 برای مشاهده محصولات، از دکمه «' + STOREFRONT_LABEL + '» استفاده کنید.');
  });

  // ── Admin decision: confirm/reject ──────────────────────────────────────────
  bot.callbackQuery(/^order_confirm_(\d+)$/, (ctx) => handleOrderDecision(ctx, 'confirmed', parseInt(ctx.match![1], 10)));
  bot.callbackQuery(/^order_reject_(\d+)$/, onRejectPressed);
  bot.callbackQuery(/^order_rejr_(\d+)_([a-z]+)$/, onRejectReasonPicked);
  bot.callbackQuery(/^reupload_(\d+)$/, onReupload);

  // ── Admin typing a custom reject reason ─────────────────────────────────────
  bot.on('message:text', async (ctx, next) => {
    const waiting = ctx.session?.awaitingRejectReasonFor;
    if (!waiting || !isAdmin(ctx)) return next();
    if (ctx.app.apps.now().getTime() - waiting.at > REJECT_INPUT_TTL_MS) {
      ctx.session.awaitingRejectReasonFor = null;
      return next();
    }
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) {
      ctx.session.awaitingRejectReasonFor = null;
      if (/^\/cancel(@\w+)?$/.test(text)) {
        await ctx.reply('❌ رد رسید لغو شد. برای رد کردن دوباره، دکمه «❌ رد پرداخت» زیر رسید را بزنید.');
        return;
      }
      return next();
    }
    if (!text) return next();
    ctx.session.awaitingRejectReasonFor = null;
    await handleOrderDecision(ctx, 'rejected', waiting.orderId, {
      reason: text.slice(0, MAX_REJECT_REASON_LENGTH),
      msg: { chatId: waiting.chatId, messageId: waiting.messageId, caption: waiting.caption },
    });
  });
}

const REJECT_INPUT_TTL_MS = 15 * 60 * 1000;

const decisionKeyboard = (orderId: number) => Markup.inlineKeyboard([[
  Markup.button.callback('✅ تایید پرداخت', 'order_confirm_' + orderId),
  Markup.button.callback('❌ رد پرداخت', 'order_reject_' + orderId),
]]);

function rejectReasonKeyboard(orderId: number) {
  const reasons = REJECT_REASONS.map((r) => Markup.button.callback(r.button, 'order_rejr_' + orderId + '_' + r.code));
  const rows = [];
  for (let i = 0; i < reasons.length; i += 2) rows.push(reasons.slice(i, i + 2));
  rows.push([Markup.button.callback('✏️ دلیل دلخواه', 'order_rejr_' + orderId + '_custom')]);
  rows.push([Markup.button.callback('▫️ بدون دلیل', 'order_rejr_' + orderId + '_none')]);
  rows.push([Markup.button.callback('🔙 بازگشت', 'order_rejr_' + orderId + '_back')]);
  return Markup.inlineKeyboard(rows);
}

/** «❌ رد پرداخت»: instead of deciding at once, ask for a reason (a decided order follows the old «already decided» path). */
async function onRejectPressed(ctx: StoreContext) {
  if (!isAdminId(ctx.app.cfg, ctx.from?.id)) return ctx.answerCallbackQuery('⛔️ دسترسی ندارید.');
  const orderId = parseInt((ctx.match as RegExpMatchArray)[1], 10);
  const order = await ctx.app.db.getOrderById(orderId);
  if (!order || order.status !== 'pending') return handleOrderDecision(ctx, 'rejected', orderId);
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup({ reply_markup: rejectReasonKeyboard(orderId).reply_markup }).catch(() => {});
}

async function onRejectReasonPicked(ctx: StoreContext) {
  if (!isAdminId(ctx.app.cfg, ctx.from?.id)) return ctx.answerCallbackQuery('⛔️ دسترسی ندارید.');
  const orderId = parseInt((ctx.match as RegExpMatchArray)[1], 10);
  const code = (ctx.match as RegExpMatchArray)[2];

  if (code === 'back') {
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup({ reply_markup: decisionKeyboard(orderId).reply_markup }).catch(() => {});
    return;
  }

  if (code === 'custom') {
    const order = await ctx.app.db.getOrderById(orderId);
    if (!order || order.status !== 'pending') return handleOrderDecision(ctx, 'rejected', orderId);
    const message = ctx.callbackQuery?.message as any;
    await ctx.scene.leave(); // an abandoned wizard must not swallow the reason text
    ctx.session.awaitingRejectReasonFor = {
      orderId, chatId: message.chat.id, messageId: message.message_id,
      caption: message.caption || '', at: ctx.app.apps.now().getTime(),
    };
    await ctx.answerCallbackQuery();
    await ctx.reply('✏️ دلیل رد سفارش #' + orderId + ' را بنویسید (حداکثر ' + MAX_REJECT_REASON_LENGTH + ' کاراکتر):');
    return;
  }

  if (code === 'none') return handleOrderDecision(ctx, 'rejected', orderId, { reason: null });
  const reason = REJECT_REASONS.find((r) => r.code === code);
  if (!reason) {
    await ctx.answerCallbackQuery('⚠️ انتخاب نامعتبر.');
    return;
  }
  return handleOrderDecision(ctx, 'rejected', orderId, { reason: reason.text });
}

/** «📸 ارسال مجدد رسید» under a rejection message. */
async function onReupload(ctx: StoreContext) {
  const order = await ctx.app.db.getOrderById(parseInt(ctx.match![1], 10));
  // Callback data is forgeable → re-check ownership and state.
  if (!order || order.customer_telegram_id !== ctx.from?.id || order.status !== 'rejected') {
    await ctx.answerCallbackQuery('❌ سفارش یافت نشد.');
    return;
  }
  const product = await ctx.app.db.getCustomerProductById(order.customer_product_id);
  if (!product || !product.is_active) {
    await ctx.answerCallbackQuery('❌ این محصول دیگر موجود نیست.');
    return;
  }
  if (product.is_available === 0) {
    await ctx.answerCallbackQuery('⛔️ این محصول فعلاً ناموجود است.');
    return;
  }
  // one new receipt per rejected order: a second press must not open another pending order
  if (await ctx.app.db.hasLaterOrder(order.customer_telegram_id, product.id, order.id)) {
    await ctx.answerCallbackQuery({ text: 'ℹ️ رسید جدید این سفارش قبلاً ارسال شده است.', show_alert: true });
    return;
  }
  // a sale that ended (or a code that is gone) since the order: never lock in the old price
  const code = order.discount_code_id ? await ctx.app.db.getDiscountCodeById(order.discount_code_id) : undefined;
  // a warranty option the order was made with must still exist (same days) and decides the unit price
  const warranty = order.warranty_option_days
    ? (await ctx.app.db.getWarranties(product.id)).find((o) => o.days === order.warranty_option_days)
    : undefined;
  const base = pricedProduct(product, warranty);
  if ((order.warranty_option_days && !warranty) || (code ? priceWithCode(base, code) : base.price) !== order.price) {
    await ctx.answerCallbackQuery();
    await showProduct(ctx, product, '⚠️ قیمت این محصول از زمان سفارش قبلی تغییر کرده است؛ لطفاً دوباره خرید کنید.\n\n');
    return;
  }
  ctx.session.awaitingReceiptFor = {
    productId: product.id, productName: order.product_name, price: order.price,
    discountCodeId: order.discount_code_id, createdAt: ctx.app.apps.now().getTime(),
    termsAcceptedAt: order.terms_accepted_at ?? null, // the new receipt is for the same accepted purchase
    ...(warranty ? { warrantyId: warranty.id, warrantyDays: warranty.days, warrantyPrice: warranty.price } : {}),
  };
  ctx.session.pendingPurchase = null;
  await ctx.answerCallbackQuery();
  const settings = await ctx.app.db.getStoreSettings();
  await ctx.reply(
    '📸 لطفاً رسید جدید پرداخت «' + order.product_name + '» به مبلغ ' + formatPrice(order.price) + ' تومان را ارسال کنید.' +
    (settings ? '\n\n💳 شماره کارت: ' + formatCardNumber(settings.card_number) + '\n👤 به نام: ' + settings.card_holder_name : ''),
  );
}

const DISCOUNT_REASON_ADMIN: Record<string, string> = {
  not_found: 'کد حذف شده',
  inactive: 'کد غیرفعال شده',
  not_owner: 'کد مخصوص مشتری دیگری است',
  wrong_product: 'کد برای این محصول نیست',
  expired: 'کد منقضی شده',
  max_uses: 'ظرفیت کد پر شده',
  already_used: 'مشتری قبلاً از این کد استفاده کرده یا ظرفیت پر شده',
  check_failed: 'بررسی کد ناموفق بود',
  below_cost: 'قیمت با این کد از قیمت خرید کمتر می‌شود',
};

/** Shared confirm/reject handler. Double-tap / second-admin safe via decideOrder's status guard. */
interface DecisionOpts {
  /** reject only: what the customer is told (null = no reason) */
  reason?: string | null;
  /** the receipt message to edit when the decision did not come from a button on it (custom reason typed) */
  msg?: { chatId: number; messageId: number; caption: string };
}

async function handleOrderDecision(ctx: StoreContext, status: 'confirmed' | 'rejected', orderId: number, opts: DecisionOpts = {}) {
  // Button presses answer the callback; the typed custom reason has no callback → plain chat replies.
  const answer = async (arg: string | { text: string; show_alert?: boolean }) => {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery(arg as any).catch(() => {});
    else await ctx.reply(typeof arg === 'string' ? arg : arg.text).catch(() => {});
  };
  const editCaption = async (caption: string) => {
    if (opts.msg) await ctx.api.editMessageCaption(opts.msg.chatId, opts.msg.messageId, { caption }).catch(() => {});
    else await ctx.editMessageCaption({ caption }).catch(() => {});
  };

  if (!isAdminId(ctx.app.cfg, ctx.from?.id)) return answer('⛔️ دسترسی ندارید.');

  const order = await ctx.app.db.getOrderById(orderId);
  if (!order) {
    await answer('❌ سفارش یافت نشد.');
    return;
  }

  const reason = status === 'rejected' ? (opts.reason ?? null) : null;
  let result;
  try {
    result = await ctx.app.db.decideOrder(orderId, { status, decidedBy: ctx.from!.id, rejectReason: reason });
  } catch (err: any) {
    console.error('❌ [Storefront] decideOrder failed:', err.message);
    await answer('❌ خطا در ثبت تصمیم.');
    return;
  }

  const originalCaption = opts.msg?.caption ?? (ctx.callbackQuery?.message as any)?.caption ?? '';

  if (result.changes === 0) {
    // Already decided — by a double-tap or another admin.
    const current = await ctx.app.db.getOrderById(orderId);
    const label = current?.status === 'confirmed' || current?.status === 'delivered' ? '✅ قبلاً تایید شده' : '❌ قبلاً رد شده';
    await answer('ℹ️ قبلاً بررسی شده.');
    await editCaption(originalCaption + '\n\n' + label + '.');
    return;
  }

  let discountWarning = '';
  // supplier-fulfilled option (SUPPLIER_PLAN.md §7.2): the engine delivers it, monshi stays out of it
  let supplierFulfilled = false;
  let enabledSources = 0;
  let confirmedProduct: Awaited<ReturnType<typeof ctx.app.db.getCustomerProductById>>;
  if (status === 'confirmed') {
    // Snapshot the product's subscription/warranty terms onto the order now
    // (the catalog item may change later).
    const product = await ctx.app.db.getCustomerProductById(order.customer_product_id);
    confirmedProduct = product;
    try {
      await ctx.app.db.setOrderSubscriptionSnapshot(orderId, {
        durationDays: product?.duration_days ?? null,
        // a warranty the customer chose (round 9) replaces the product-level one; its clock then runs from delivery as usual
        warrantyDays: order.warranty_option_days ?? product?.warranty_days ?? null,
      });
    } catch (err: any) {
      console.error('❌ [Storefront] setOrderSubscriptionSnapshot failed for order #' + orderId + ':', err.message);
    }

    try {
      const sources = await sourceSummary(ctx.app, order.customer_product_id);
      supplierFulfilled = sources.total > 0;
      enabledSources = sources.enabled;
      if (supplierFulfilled) await markSupplierFulfillment(ctx.app, orderId);
    } catch (err: any) {
      console.error('❌ [Storefront] supplier check failed for order #' + orderId + ':', err.message);
    }

    if (order.discount_code_id) {
      // Re-check the code's rules at confirm time (not just at code-entry time), then record the
      // redemption atomically — two receipts sent with the same code can't both consume it.
      const revalidation = await validateDiscountCodeForOrder(
        ctx.app, order.discount_code_id, product, order.customer_telegram_id,
      );
      let reason: string | null = revalidation.ok ? null : revalidation.reason;
      if (revalidation.ok) {
        try {
          if (!(await ctx.app.db.redeemDiscountCodeAtomic(order.discount_code_id, order.customer_telegram_id, order.id))) {
            reason = 'already_used'; // lost the race to another order with the same code (per-customer or max_uses)
          }
        } catch (err: any) {
          console.error('❌ [Storefront] redeemDiscountCodeAtomic failed:', err.message);
        }
      }
      if (reason) {
        console.warn(
          '⚠️ [Storefront] Order #' + orderId + ' confirmed, but its discount code (id ' +
          order.discount_code_id + ') is no longer valid at confirm time (reason: ' + reason + ') — redemption NOT recorded.',
        );
        // The receipt was paid at the discounted price: the admin must know before delivering.
        discountWarning =
          '\n⚠️ کد تخفیف این سفارش هنگام تایید دیگر معتبر نبود (' + (DISCOUNT_REASON_ADMIN[reason] ?? reason) + ').' +
          ' مبلغ پرداخت‌شده با تخفیف: ' + formatPrice(order.price) + ' تومان' +
          (product ? '؛ قیمت اصلی: ' + formatPrice(product.price) + ' تومان' : '') + '.';
      }
    }
  }

  const label = status === 'confirmed' ? '✅ تایید شد' : '❌ رد شد';
  await answer(discountWarning ? { text: label + discountWarning, show_alert: true } : label);
  await editCaption(originalCaption + '\n\n' + label + ' (توسط ادمین).' + (reason ? '\n📝 دلیل: ' + reason : '') + discountWarning +
    (supplierFulfilled ? '\n🔌 تحویل خودکار از تأمین‌کننده' : ''));

  // round 9: the chosen warranty is repeated to the customer (its clock starts at delivery)
  const warrantyNote = status === 'confirmed' && order.warranty_option_days
    ? '\n\n🛡 ' + warrantyTitle(order.warranty_option_days) + ' — ' + warrantyLine(order.warranty_option_days) + ' (از زمان تحویل)'
    : '';
  const customerMsg = (status === 'confirmed'
    ? supplierFulfilled
      ? SUPPLIER_CONFIRM_TEXT(order.product_name)
      : '✅ پرداخت شما تایید شد! سفارش «' + order.product_name + '» با موفقیت ثبت شد.\n\n' +
        '📩 برای انجام فرایند فعال‌سازی «' + order.product_name + '» به این آیدی پیام بدید: ' + ACTIVATION_CONTACT
    : '❌ متاسفانه رسید پرداخت شما تایید نشد. لطفاً دوباره تلاش کنید یا با پشتیبانی تماس بگیرید.' +
      (reason ? '\n\n📝 دلیل: ' + reason : '')) + warrantyNote;
  const customerExtra = status === 'rejected' && reason !== DUPLICATE_REASON_TEXT
    ? Markup.inlineKeyboard([[Markup.button.callback('📸 ارسال مجدد رسید', 'reupload_' + orderId)]])
    : {};

  try {
    await ctx.api.sendMessage(order.customer_telegram_id, customerMsg, customerExtra);
  } catch (err: any) {
    console.warn('⚠️ [Storefront] Failed to notify customer ' + order.customer_telegram_id + ':', err.message);
  }

  // Tell monshi last, so the customer sees the store's "confirmed" message first. Supplier orders never reach it.
  if (status === 'confirmed') {
    if (!supplierFulfilled) {
      try {
        await storeOrderPaid(ctx.app.apps, {
          order_id: orderId,
          customer_id: order.customer_telegram_id,
          product: order.product_name + (order.warranty_option_days ? ' · ' + warrantyTag(order.warranty_option_days) : ''),
        });
      } catch (err: any) {
        console.error('❌ [Storefront] Bridge failed for order #' + orderId + ':', err.message);
      }
    }
    // an invited customer's first confirmed purchase counts for their inviter
    try {
      await onPurchaseConfirmed(ctx.app, { id: orderId, customer_telegram_id: order.customer_telegram_id, price: order.price });
    } catch (err: any) {
      console.error('❌ [Storefront] Referral qualification failed for order #' + orderId + ':', err.message);
    }
    if (supplierFulfilled) {
      try {
        await startSupplierFulfillment(ctx.app, order, confirmedProduct, enabledSources);
      } catch (err: any) {
        console.error('❌ [Storefront] Supplier fulfillment failed to start for order #' + orderId + ':', err.message);
      }
    }
  }

  console.log('🧾 [Storefront] Order #' + orderId + ' ' + status + ' by admin ' + ctx.from!.id + '.');
}
