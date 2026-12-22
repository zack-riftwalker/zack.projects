import { Bot, GrammyError, session, type BotError } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import type { StoreApp } from '../apps';
import { D1SessionStorage } from '../lib/session';
import { Stage } from '../lib/wizard';
import { CLOSED_ALERT, CLOSED_TEXT, isClosed } from '../lib/closure';
import { isAdminId } from './config';
import { registerAdminPanelHandler, adminPanelKeyboard, ADMIN_PANEL_LABELS, PANEL_WELCOME } from './handlers/adminPanel';
import { announceWizard } from './handlers/announceWizard';
import { customerProductsWizard, customerProductsDeactivateWizard } from './handlers/customerProducts';
import { customerProductsEditWizard } from './handlers/customerProductsEdit';
import { registerStorefrontHandler } from './handlers/storefront';
import { ensureUiV2, noteIncoming, showMainMenu } from './ui';
import { registerSalesReportHandler } from './handlers/salesReport';
import {
  discountCodeAddWizard, discountCodeEditWizard, discountCodeRenewWizard, discountCodeStartWizard, registerDiscountCodeHandler,
} from './handlers/discountCodes';
import { storeSettingsWizard } from './handlers/storeSettings';
import { sourceLinkWizard } from './handlers/sourceLink';
import { parseSourcePayload } from './source';
import { manualPurchaseWizard, handleManualPurchaseStart } from './handlers/manualPurchases';
import { registerBridgeHandler } from './bridgeHandlers';
import { registerReferralHandler } from './handlers/referralPanel';
import { registerAnnounceScheduleHandler } from './handlers/announceSchedule';
import { registerPriceScheduleAdmin } from './handlers/priceScheduleAdmin';
import { registerWarrantyAdmin } from './handlers/warrantyAdmin';
import { registerSupplierPanel, supplierTextMiddleware } from './handlers/supplierPanel';
import { registerFulfillmentAdmin } from './handlers/fulfillmentAdmin';
import { registerOpenOrders } from './handlers/openOrders';
import { registerStockAdmin } from './handlers/stockAdmin';
import { registerAccountView } from './handlers/accountView';
import { STAGE_BYPASS_RE } from './supplierInput';
import { REF_PAYLOAD_RE, handleRefStart } from './referrals';
import type { StoreContext, StoreSession } from './types';

export function logBotError(err: BotError<any>): void {
  const e = err.error;
  const code = e instanceof GrammyError ? e.error_code : undefined;
  const updateType = Object.keys(err.ctx?.update ?? {}).find((k) => k !== 'update_id') ?? 'unknown';
  if (code === 403) {
    console.warn('⚠️  [Bot] 403 Forbidden (bot blocked) for update "' + updateType + '" from ID:', err.ctx?.from?.id ?? 'N/A');
    return;
  }
  if (code === 429) {
    const retryAfter = (e as GrammyError).parameters?.retry_after ?? '?';
    console.warn('⚠️  [Bot] 429 Too Many Requests — retry after', retryAfter, 'seconds.');
    return;
  }
  console.error('❌ [Bot] Unhandled error for update type "' + updateType + '":', (e as Error)?.message ?? e);
}

export const STORE_COMMANDS = [
  { command: 'start', description: '🏠 منوی اصلی' },
  { command: 'products', description: '🛍 محصولات' },
];
const ADMIN_COMMANDS = [
  { command: 'orders', description: '📦 سفارش‌های در حال انجام' },
  { command: 'panel', description: '🎛 پنل مدیریت' },
  { command: 'warranty', description: '🛡 گزینه‌های گارانتی محصول' },
];

export function createStoreBot(app: StoreApp, botInfo: UserFromGetMe): Bot<StoreContext> {
  const bot = new Bot<StoreContext>(app.cfg.token, { botInfo });
  // Use the shared, budget-counted Api (also what tests inject).
  (bot as any).api = app.api;
  const isAdmin = (id: number | undefined) => isAdminId(app.cfg, id);

  bot.catch(logBotError);

  bot.use(async (ctx, next) => {
    ctx.app = app;
    await next();
  });

  // Private chats only (sessions are keyed per private chat).
  bot.use(async (ctx, next) => {
    if (ctx.chat?.type !== 'private') return;
    await next();
  });

  const sessionStorage = new D1SessionStorage<StoreSession>(app.raw);
  const sessionKey = (ctx: { from?: { id: number }; chat?: { id: number } }) => (ctx.from && ctx.chat ? `${ctx.from.id}:${ctx.chat.id}` : undefined);
  bot.use(session<StoreSession, StoreContext>({ initial: () => ({}), storage: sessionStorage, getSessionKey: sessionKey }));
  bot.use(async (ctx, next) => {
    ctx.flushSession = async () => {
      const key = sessionKey(ctx);
      if (key && ctx.session) await sessionStorage.write(key, ctx.session);
    };
    await next();
  });

  bot.use(async (ctx, next) => {
    noteIncoming(ctx);
    await next();
  });

  // Shop closed: customers get the notice only. Let through: /start (customer + attribution are still recorded, see below)
  // and a receipt from someone who began checkout before the closure (they may have already paid).
  bot.use(async (ctx, next) => {
    if (!isClosed(app.apps.now()) || isAdmin(ctx.from?.id)) return next();
    const m = ctx.message;
    if (/^\/start(@\w+)?(\s|$)/.test(m?.text ?? '')) return next();
    if ((m?.photo || m?.document) && ctx.session?.awaitingReceiptFor) return next();
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: CLOSED_ALERT, show_alert: true });
    else if (m) await ctx.reply(CLOSED_TEXT);
  });

  // supplier prompts take their typed answer before any wizard can (SUPPLIER_PLAN.md §9.1)
  bot.use(supplierTextMiddleware(isAdmin));

  const stage = new Stage<StoreContext>([
    announceWizard, customerProductsWizard, customerProductsDeactivateWizard, customerProductsEditWizard,
    discountCodeAddWizard, discountCodeEditWizard, discountCodeRenewWizard, discountCodeStartWizard,
    storeSettingsWizard,
    manualPurchaseWizard, sourceLinkWizard,
  ], {
    // receipt decisions / manual delivery must work even while the admin is half-way through a wizard
    bypass: (ctx) => STAGE_BYPASS_RE.test(ctx.callbackQuery?.data ?? ''),
    // /start, /panel and the panel buttons leave the wizard instead of becoming its input (e.g. a product named "/start")
    exit: (ctx) => /^\/(start|panel|products|orders|warranty)(@\w+)?(\s|$)/.test(ctx.message?.text ?? '') || ADMIN_PANEL_LABELS.includes(ctx.message?.text ?? ''),
  });
  bot.use(stage.middleware());

  // /start — admins go straight into the panel, everyone else into the storefront.
  bot.command('start', async (ctx) => {
    try {
      if (ctx.session && isAdmin(ctx.from?.id)) {
        ctx.session.awaitingSupplierInput = null;
        ctx.session.supplierWizard = null;
        ctx.session.supplierImport = null;
      }
      const payload = typeof ctx.match === 'string' ? ctx.match.trim() : '';
      if (isAdmin(ctx.from?.id)) {
        // the ☰ menu (bottom left) for everyone; an admin's /start (re)sets it, never blocking the panel
        await ctx.api.setMyCommands(STORE_COMMANDS).catch((err) => console.warn('⚠️ [Bot] setMyCommands failed:', err?.message));
        // the admin's own ☰ menu also lists the admin commands
        await ctx.api.setMyCommands([...STORE_COMMANDS, ...ADMIN_COMMANDS], { scope: { type: 'chat', chat_id: ctx.from!.id } })
          .catch((err) => console.warn('⚠️ [Bot] admin setMyCommands failed:', err?.message));
        if (await handleManualPurchaseStart(ctx, payload)) return;
        await ctx.reply(
          '👋 *سلام مدیر!*\n\n' +
          'به ربات فروشگاه خوش آمدید. 🎓\n\n' +
          '📌 یک دسته را انتخاب کنید تا دکمه‌هایش باز شود.',
          { parse_mode: 'Markdown', ...adminPanelKeyboard() },
        );
        return;
      }

      const upserted = await ctx.app.db.upsertCustomer({
        telegramId: ctx.from!.id,
        displayName: ctx.from!.first_name || ctx.from!.username || String(ctx.from!.id),
        username: ctx.from!.username ?? null,
      });

      // /start ref_<code>: remember who invited this (brand-new) customer; never blocks the welcome
      const refMatch = REF_PAYLOAD_RE.exec(payload);
      if (refMatch) {
        try {
          await handleRefStart(ctx.app, ctx.from!.id, refMatch[1], upserted.changes === 1);
        } catch (err: any) {
          console.error('❌ [Bot] referral attribution failed:', err.message);
        }
      }

      // /start src_<name>: first touch only — a brand-new customer gets the source, an existing one never changes; never blocks the welcome
      const source = parseSourcePayload(payload);
      if (source && upserted.changes === 1) {
        try {
          await ctx.app.db.setCustomerSource(ctx.from!.id, source);
        } catch (err: any) {
          console.error('❌ [Bot] source attribution failed:', err.message);
        }
      }

      // closed: the claim link stays unused for after the reopening
      if (isClosed(ctx.app.apps.now())) {
        await ctx.reply(CLOSED_TEXT);
        return;
      }
      if (await handleManualPurchaseStart(ctx, payload)) return;

      await ensureUiV2(ctx);
      await showMainMenu(ctx);
    } catch (err: any) {
      console.error('❌ [Bot] /start handler error:', err.message);
    }
  });

  bot.command('panel', async (ctx) => {
    if (ctx.session && isAdmin(ctx.from?.id)) {
      ctx.session.awaitingSupplierInput = null;
      ctx.session.supplierWizard = null;
      ctx.session.supplierImport = null;
    }
    if (isAdmin(ctx.from?.id)) {
      await ctx.reply(PANEL_WELCOME, adminPanelKeyboard());
      return;
    }
    await ensureUiV2(ctx);
    await showMainMenu(ctx);
  });

  registerAdminPanelHandler(bot, isAdmin);
  registerSalesReportHandler(bot, isAdmin);
  registerReferralHandler(bot, isAdmin);
  registerAnnounceScheduleHandler(bot, isAdmin);
  registerPriceScheduleAdmin(bot, isAdmin);
  registerWarrantyAdmin(bot, isAdmin);
  registerSupplierPanel(bot, isAdmin);
  registerFulfillmentAdmin(bot, isAdmin);
  registerOpenOrders(bot, isAdmin);
  registerStockAdmin(bot, isAdmin);
  registerAccountView(bot);
  registerDiscountCodeHandler(bot, isAdmin);
  registerBridgeHandler(bot);
  registerStorefrontHandler(bot);

  // Fallback for unmatched text from admins.
  bot.on('message:text', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.reply('🤖 این پیام با هیچ عملیاتی مطابقت نداشت. برای باز کردن پنل /panel را بزنید.')
      .catch((err) => console.error('❌ [Bot] Fallback reply failed:', err.message));
  });

  return bot;
}
