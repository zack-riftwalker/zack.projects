import { describe, expect, it } from 'vitest';
import { ADMIN, makeTestEnv } from '../helpers/env';
import { callbackUpdate, textUpdate } from '../helpers/updates';
import { q, seedProduct } from '../helpers/seed';
import { loadCatalogEntries } from '../../src/store/catalog';

describe('↕️ ترتیب محصولات', () => {
  it('select a product, move it up and down; the storefront order follows; non-admins get nothing', async () => {
    const t = makeTestEnv({ monshi: false });
    const gpt = seedProduct(t, { name: 'GPT' });
    const notion = seedProduct(t, { name: 'Notion' });
    const gem = seedProduct(t, { name: 'Gemini' });
    const order = async () => (await loadCatalogEntries(t.apps().store!)).map((e) => e.label.split('  |')[0]);

    await t.send('store', textUpdate(ADMIN, '↕️ ترتیب محصولات'));
    expect(t.tg.texts(ADMIN.id).at(-1)).toContain('روی محصولی که می‌خواهید جابه‌جا شود بزنید');

    await t.send('store', callbackUpdate(ADMIN, 'pord_sel_prod_' + gem));
    const kb = t.tg.of('editMessageText').at(-1)!.payload.reply_markup.inline_keyboard;
    expect(kb[2][0].text.startsWith('👉 3. Gemini')).toBe(true);
    expect(kb[3].map((b: any) => b.text)).toEqual(['⬆️ بالا', '⬇️ پایین']);

    await t.send('store', callbackUpdate(ADMIN, 'pord_up_prod_' + gem));
    await t.send('store', callbackUpdate(ADMIN, 'pord_up_prod_' + gem));
    expect(await order()).toEqual(['Gemini', 'GPT', 'Notion']);
    await t.send('store', callbackUpdate(ADMIN, 'pord_up_prod_' + gem)); // already first
    expect(t.tg.of('answerCallbackQuery').at(-1)!.payload.text).toBe('جای بیشتری نیست.');
    await t.send('store', callbackUpdate(ADMIN, 'pord_dn_prod_' + gpt));
    expect(await order()).toEqual(['Gemini', 'Notion', 'GPT']);
    expect(q(t.storeDb, 'SELECT id, sort_order FROM customer_products ORDER BY sort_order').map((r) => r.id)).toEqual([gem, notion, gpt]);

    await t.send('store', callbackUpdate({ id: 4242, first_name: 'x' }, 'pord_dn_prod_' + gem));
    expect(await order()).toEqual(['Gemini', 'Notion', 'GPT']);
  });
});
