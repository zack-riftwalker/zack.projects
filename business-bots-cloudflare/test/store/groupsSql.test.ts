import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeD1 } from '../helpers/fakeD1';

const SQL = readFileSync(join(process.cwd(), 'scripts', 'groups_gpt_gemini_notion.sql'), 'utf8');
const NAMES: Record<number, string> = {
  1: 'چت جیپیتی پلاس اکانت آماده - یکماهه', 2: 'جمینای ۱۸ ماهه', 3: 'Notion AI - سه ماهه', 4: 'ChatGPT اشتراکی - 4نفره', 5: 'جمینای ۲ ساله',
  6: 'جمینای ۱ ساله', 7: 'ChatGPT business(دعوت به ورک اسپیس)', 8: 'جمینای پرو فمیلی-3ماهه', 9: 'جمینای پرو-3ماهه',
};

function store(withGemini = true): FakeD1 {
  const f = new FakeD1().migrate('store');
  if (withGemini) f.sqlite.exec("INSERT INTO product_groups (id, name, sort_order) VALUES (1, 'Gemini', 7)");
  for (const [id, name] of Object.entries(NAMES)) {
    f.sqlite.prepare('INSERT INTO customer_products (id, name, price, is_available, compare_at_price) VALUES (?, ?, ?, ?, ?)')
      .run(Number(id), name, 1000 * Number(id), [2, 5, 6].includes(Number(id)) ? 0 : 1, Number(id) === 4 ? 1500 : null);
  }
  // an unrelated product that must stay untouched
  f.sqlite.exec("INSERT INTO customer_products (id, name, price, group_id, option_label, sort_order) VALUES (50, 'Other', 5, NULL, NULL, 3)");
  return f;
}
const rows = (f: FakeD1, sql: string) => f.sqlite.prepare(sql).all() as any[];
const protectedCols = (f: FakeD1) => JSON.stringify(rows(f, 'SELECT id, name, price, is_available, compare_at_price, terms_text, duration_days, warranty_days, is_active, cost_toman, pricing_mode FROM customer_products ORDER BY id'));

describe('scripts/groups_gpt_gemini_notion.sql', () => {
  it('creates ChatGPT and Notion, reuses Gemini (id 1, unchanged) and groups exactly the listed products', () => {
    const f = store();
    const before = protectedCols(f);
    f.applyMigration(SQL);
    expect(rows(f, 'SELECT id, name, sort_order FROM product_groups ORDER BY id')).toEqual([
      { id: 1, name: 'Gemini', sort_order: 7 }, { id: 2, name: 'ChatGPT', sort_order: 0 }, { id: 3, name: 'Notion', sort_order: 0 },
    ]);
    const g = (id: number) => rows(f, 'SELECT group_id, option_label, sort_order FROM customer_products WHERE id = ?'.replace('?', String(id)))[0];
    expect([1, 4, 7].map((i) => g(i).group_id)).toEqual([2, 2, 2]);
    expect([9, 8, 2, 5, 6].map((i) => g(i).group_id)).toEqual([1, 1, 1, 1, 1]);
    expect(g(3).group_id).toBe(3);
    // every grouped option has a label (the bot requires one) and the order is the listed one
    for (const i of [1, 2, 3, 4, 5, 6, 7, 8, 9]) expect(g(i).option_label, 'label of ' + i).toBeTruthy();
    expect(rows(f, 'SELECT id FROM customer_products WHERE group_id = 1 ORDER BY sort_order').map((r) => r.id)).toEqual([9, 8, 2, 5, 6]);
    expect(rows(f, 'SELECT id FROM customer_products WHERE group_id = 2 ORDER BY sort_order').map((r) => r.id)).toEqual([1, 4, 7]);
    // nothing but group_id / option_label / sort_order changed (price, name, availability, sale price, ...)
    expect(protectedCols(f)).toBe(before);
    // the unrelated product is untouched
    expect(rows(f, 'SELECT group_id, option_label, sort_order FROM customer_products WHERE id = 50')).toEqual([{ group_id: null, option_label: null, sort_order: 3 }]);
  });

  it('is idempotent: a second run changes nothing', () => {
    const f = store();
    f.applyMigration(SQL);
    const snap = () => JSON.stringify([rows(f, 'SELECT * FROM product_groups ORDER BY id'), rows(f, 'SELECT * FROM customer_products ORDER BY id')]);
    const once = snap();
    f.applyMigration(SQL);
    expect(snap()).toBe(once);
  });

  it('if no group has id 1 it is created as «Gemini»; an existing ChatGPT group is reused', () => {
    const f = store(false);
    f.sqlite.exec("INSERT INTO product_groups (id, name) VALUES (9, 'ChatGPT')");
    f.applyMigration(SQL);
    expect(rows(f, 'SELECT id, name FROM product_groups ORDER BY id')).toEqual([{ id: 1, name: 'Gemini' }, { id: 9, name: 'ChatGPT' }, { id: 10, name: 'Notion' }]);
    expect(rows(f, 'SELECT group_id FROM customer_products WHERE id = 1')[0].group_id).toBe(9);
  });

  it('only touches the listed product ids and the three columns', () => {
    const stmts = SQL.replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
    for (const s of stmts) {
      if (/^UPDATE/i.test(s)) {
        expect(s).toMatch(/SET group_id = .*, option_label = '.*',\s+sort_order = \d+ WHERE id = \d$/s);
        const set = s.slice(s.indexOf(' SET ') + 5, s.lastIndexOf(' WHERE '));
        expect(set.replace(/\(SELECT MIN\(id\) FROM product_groups WHERE name = '[^']*'\)/g, '')).not.toMatch(/\b(price|name|is_available|compare_at_price)\s*=/i);
      } else {
        expect(s).toMatch(/^INSERT INTO product_groups/i);
      }
    }
    expect(SQL).not.toMatch(/\b(DROP|DELETE)\b/i);
  });
});
