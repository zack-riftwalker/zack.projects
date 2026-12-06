import type { Bot } from 'grammy';
import { Markup } from '../../lib/markup';
import { loadCatalogEntries, type CatalogEntry } from '../catalog';
import type { StoreApp } from '../../apps';
import type { StoreContext } from '../types';

export const PRODUCT_ORDER_LABEL = '↕️ ترتیب محصولات';

/** 'prod_5' / 'grp_2' from a catalog entry's callback */
const refOf = (e: CatalogEntry) => e.callback.replace(/^cust_(prod|grp)_/, '$1_');

async function screen(app: StoreApp, selected: string | null) {
  const entries = await loadCatalogEntries(app);
  const text = '↕️ ترتیب محصولات\n\nهمین ترتیب در منوی ربات و منوی ایتا دیده می‌شود.\n' +
    (selected ? 'با ⬆️ ⬇️ محصول انتخاب‌شده (👉) را جابه‌جا کنید.' : 'روی محصولی که می‌خواهید جابه‌جا شود بزنید.');
  const rows = entries.map((e, i) => {
    const ref = refOf(e);
    return [Markup.button.callback((ref === selected ? '👉 ' : '') + (i + 1) + '. ' + e.label, 'pord_sel_' + ref)];
  });
  if (selected) rows.push([Markup.button.callback('⬆️ بالا', 'pord_up_' + selected), Markup.button.callback('⬇️ پایین', 'pord_dn_' + selected)]);
  rows.push([Markup.button.callback('✅ تمام', 'pord_close')]);
  return { text, kb: Markup.inlineKeyboard(rows) };
}

export function registerProductOrder(bot: Bot<StoreContext>, isAdmin: (id: number | undefined) => boolean) {
  bot.hears(PRODUCT_ORDER_LABEL, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const { text, kb } = await screen(ctx.app, null);
    await ctx.reply(text, kb);
  });

  bot.callbackQuery(/^pord_(sel|up|dn)_((?:prod|grp)_\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const [, action, ref] = ctx.match!;
    if (action !== 'sel') {
      const entries = await loadCatalogEntries(ctx.app);
      const i = entries.findIndex((e) => refOf(e) === ref);
      const j = action === 'up' ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= entries.length) return void (await ctx.answerCallbackQuery(i < 0 ? 'این محصول دیگر در فهرست نیست.' : 'جای بیشتری نیست.').catch(() => {}));
      [entries[i], entries[j]] = [entries[j], entries[i]];
      await ctx.app.db.setCatalogOrder(entries.map((e) => {
        const [kind, id] = refOf(e).split('_');
        return { kind: kind as 'prod' | 'grp', id: Number(id) };
      }));
    }
    await ctx.answerCallbackQuery().catch(() => {});
    const { text, kb } = await screen(ctx.app, ref);
    await ctx.editMessageText(text, kb).catch(() => {});
  });

  bot.callbackQuery('pord_close', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    await ctx.answerCallbackQuery('ذخیره شد ✅').catch(() => {});
    await ctx.editMessageText('✅ ترتیب محصولات ذخیره شد.').catch(() => {});
  });
}
