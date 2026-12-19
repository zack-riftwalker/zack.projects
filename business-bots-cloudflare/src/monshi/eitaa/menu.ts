/**
 * Eitaa auto-reply content (EITAA_MENU_PLAN.md §2.2): the keyword matcher and the pure builders of the menu, the price
 * list and a product reply. Texts are plain text + Telegram-style entities (UTF-16 offsets); toEitaaEntities converts
 * them for messages.sendMessage. Reads the store only — never writes to it.
 */
import type { MessageEntity } from 'grammy/types';
import type { MonshiApp } from '../../apps';
import type { CustomerProduct } from '../../store/db';
import { buildCatalogEntries, hasCompareAt, priceLines, priceStrikeEntity, sortOptions } from '../../store/catalog';
import { RichText, withHeader } from '../../store/ui';
import { formatPrice } from '../../lib/time';
import { normalizeKeyword, PRICE_WORDS } from '../../lib/keyword';

export { normalizeKeyword };

export type EitaaProduct = CustomerProduct;
export interface Built { text: string; entities: MessageEntity[] }
export type Match =
  | { kind: 'menu' } | { kind: 'prices' }
  | { kind: 'product'; product: EitaaProduct } | { kind: 'buy'; product: EitaaProduct }
  | null;

export const DEFAULT_GREETING = 'سلام 👋 خوش اومدید';
export const MAX_REPLY_UNITS = 4000;

/** Active products in the order of the store catalog; null = the store isn't configured (the feature is off). One D1 statement. */
export async function loadEitaaProducts(app: MonshiApp): Promise<EitaaProduct[] | null> {
  const store = app.apps.store;
  if (!store) return null;
  return orderCatalogRows(await store.db.getEitaaProducts());
}

/**
 * Rows of getEitaaProducts → the store catalog order (standalone products and groups by sort_order, a group's options
 * by sortOptions). Shared with the Eitaa mini app, so its list and «خرید N» numbers match the chat menu.
 */
export function orderCatalogRows<T extends EitaaProduct & { group_sort?: number | null }>(rows: T[]): T[] {
  const groups = [...new Set(rows.filter((p) => p.group_id != null).map((p) => p.group_id!))]
    .map((id) => ({ id, name: '', sort_order: rows.find((p) => p.group_id === id)!.group_sort ?? 0 }));
  const ordered: T[] = [];
  for (const e of buildCatalogEntries(rows, groups)) {
    const id = Number(e.callback.replace(/^cust_(prod|grp)_/, ''));
    if (e.callback.startsWith('cust_prod_')) ordered.push(rows.find((p) => p.id === id)!);
    else ordered.push(...(sortOptions(rows.filter((p) => p.group_id === id)) as T[]));
  }
  return ordered;
}

// ─── matching ────────────────────────────────────────────────────────────────

export function matchMessage(text: string | null | undefined, products: EitaaProduct[]): Match {
  const t = normalizeKeyword(text ?? '');
  if (!t || t.split(' ').length > 3) return null;
  if (t === 'منو') return { kind: 'menu' };
  if (PRICE_WORDS.has(t)) return { kind: 'prices' };
  const find = (k: string) => (k ? products.find((p) => p.eitaa_keyword && normalizeKeyword(p.eitaa_keyword) === k) : undefined);
  // a number = the product with that number in the menu (the available ones, in catalog order)
  const findAny = (k: string) => {
    const n = menuNumber(k);
    return n ? products.filter(isAvailable)[n - 1] : find(k);
  };
  if (t.startsWith('خرید ')) {
    const p = findAny(t.slice(5));
    return p ? { kind: 'buy', product: p } : noProduct(t.slice(5));
  }
  for (const prefix of ['شرایط ', 'قیمت ']) {
    if (t.startsWith(prefix)) {
      const p = findAny(t.slice(prefix.length));
      return p ? { kind: 'product', product: p } : noProduct(t.slice(prefix.length));
    }
  }
  const p = findAny(t);
  return p ? { kind: 'product', product: p } : noProduct(t);
}

/** a number past the end of the menu gets the menu again, never the model */
const noProduct = (k: string): Match => (menuNumber(k) > 0 ? { kind: 'menu' } : null);

/** «5», «۵», «٥», «5️⃣» → 5; anything else → 0 */
function menuNumber(s: string): number {
  const d = s.replace(/[\uFE0F\u20E3]/g, '').replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660));
  return /^\d{1,2}$/.test(d) ? Number(d) : 0;
}

/** 5 → 5️⃣, 12 → 1️⃣2️⃣ */
const keycap = (n: number): string => [...String(n)].map((c) => c + '\uFE0F\u20E3').join('');

// ─── builders ────────────────────────────────────────────────────────────────

/** product names in the store start with U+200F */
const cleanName = (name: string): string => name.replace(/^[‏‎]+/, '');
const isAvailable = (p: EitaaProduct): boolean => p.is_available !== 0;

class Out {
  text = '';
  entities: MessageEntity[] = [];
  add(s: string): this { this.text += s; return this; }
  code(s: string): this {
    this.entities.push({ type: 'code', offset: this.text.length, length: s.length });
    this.text += s;
    return this;
  }
  bold(s: string): this { return this.mark('bold', s); }
  strike(s: string): this { return this.mark('strikethrough', s); }
  private mark(type: 'bold' | 'strikethrough', s: string): this {
    this.entities.push({ type, offset: this.text.length, length: s.length });
    this.text += s;
    return this;
  }
  done(): Built { return { text: this.text, entities: this.entities }; }
}

/** the stock list stops (with a «…» line) before the whole text passes this many UTF-16 units */
const STOCK_TEXT_LIMIT = 3500;
const LINE = '━━━━━━━━━━━━━━';

/** The numbered product list; `tail` = units the rest of the message needs after it, so the footer always fits. */
function addStock(o: Out, products: EitaaProduct[], tail: number): void {
  const avail = products.filter(isAvailable);
  if (!avail.length) { o.add('📦 فعلاً محصولی موجود نیست.'); return; }
  o.add('🛍 محصولات امروز\n' + LINE);
  const limit = STOCK_TEXT_LIMIT - tail - 2;
  for (const [i, p] of avail.entries()) {
    const rest = '\n      💰 ' + formatPrice(p.price) + ' تومان' + (hasCompareAt(p) ? ' 🔥 به‌جای ' : '');
    const was = hasCompareAt(p) ? formatPrice(p.compare_at_price!) : '';
    // RLM first: a line that starts with a Latin name would otherwise turn left-to-right
    const head = '\n\u200f' + keycap(i + 1) + ' ';
    if (o.text.length + head.length + cleanName(p.name).length + rest.length + was.length > limit) { o.add('\n…'); break; }
    o.add(head).bold(cleanName(p.name)).add(rest);
    if (was) o.strike(was);
  }
  o.add('\n' + LINE);
}

export function buildMenu(greeting: string, products: EitaaProduct[]): Built {
  const o = new Out();
  o.add(greeting + '\n' + LINE + '\n');
  addStock(o, products, 160);
  if (products.some(isAvailable)) o.add('\n👈 فقط «شماره»ی محصول را بفرستید\n      مثلاً ').code('1').add(' ← توضیحات و خرید\n' + LINE);
  o.add('\n').code('منو').add(' · ').code('قیمت').add(' · یا سؤالتون رو بنویسید 🙂');
  return o.done();
}

export function buildPrices(products: EitaaProduct[]): Built {
  const o = new Out();
  addStock(o, products, 60);
  o.add('\n👈 شماره‌ی محصول را بفرستید · ').code('منو').add(' ← منوی کامل');
  return o.done();
}

/** cuts `text` to `max` units at a line break (when there is one) and clips the entities to what is kept */
function cutAtLine(text: string, entities: MessageEntity[], max: number): { text: string; entities: MessageEntity[] } {
  if (text.length <= max) return { text, entities };
  let cut = text.slice(0, Math.max(0, max));
  const nl = cut.lastIndexOf('\n');
  if (nl > 0) cut = cut.slice(0, nl);
  else if (/[\uD800-\uDBFF]/.test(cut.slice(-1))) cut = cut.slice(0, -1); // never split a surrogate pair
  const kept = entities
    .filter((e) => e.offset < cut.length)
    .map((e) => ({ ...e, length: Math.min(e.length, cut.length - e.offset) }));
  return { text: cut, entities: kept };
}

/** `number` = the product's number in the menu: the buy hint then uses it, so no keyword is needed */
/** the product's number in the menu (1-based), or undefined when it isn't listed */
export function menuNumberOf(products: EitaaProduct[], product: EitaaProduct): number | undefined {
  const i = products.filter(isAvailable).findIndex((p) => p.id === product.id);
  return i < 0 ? undefined : i + 1;
}

export function buildProductReply(product: EitaaProduct, number?: number): Built {
  const head = new RichText();
  head.add('📦 ' + cleanName(product.name) + '\n');
  const prices = priceLines(product);
  const strike = priceStrikeEntity(product, prices, head.text.length);
  if (strike) head.entities.push(strike);
  head.add(prices + '\n' + (isAvailable(product) ? '✅ موجود' : '⛔️ فعلاً ناموجود'));

  const footer = new Out();
  const buyWord = number ? String(number) : product.eitaa_keyword?.trim();
  if (isAvailable(product) && buyWord) footer.add('\n\n🛒 برای خرید بنویسید:  ').code('خرید ' + buyWord);

  let { text, entities } = head;
  const terms = product.terms_text?.trim() ? product.terms_text : null;
  if (terms) {
    const room = MAX_REPLY_UNITS - head.text.length - 2 - footer.text.length - 1;
    const full = terms.length <= room;
    const t = full ? { text: terms, entities: (product.terms_entities ?? []) as MessageEntity[] } : cutAtLine(terms, (product.terms_entities ?? []) as MessageEntity[], room);
    const joined = withHeader(head.text + '\n\n', head.entities, t.text + (full ? '' : '…'), t.entities);
    text = joined.text;
    entities = joined.entities;
  }
  const base = text.length;
  return { text: text + footer.text, entities: [...entities, ...footer.entities.map((e) => ({ ...e, offset: e.offset + base }))] };
}

/** «خرید X» on an available product: amount + copyable card number + where to send the receipt (like the store bot after the terms) */
export function buildPayment(product: EitaaProduct, card: { card_number: string; card_holder_name: string }): Built {
  const o = new Out();
  o.add('✅ درخواست خرید «' + cleanName(product.name) + '» ثبت شد.\n\n');
  o.add('💰 مبلغ قابل پرداخت: ' + formatPrice(product.price) + ' تومان\n\n');
  o.add('💳 شماره کارت (لمس کنید تا کپی شود):\n').code(card.card_number).add('\n');
  if (card.card_holder_name) o.add('👤 به نام: ' + card.card_holder_name + '\n');
  o.add('\n📸 بعد از پرداخت، عکس رسید را همین‌جا بفرستید.');
  return o.done();
}

// ─── Eitaa entities ──────────────────────────────────────────────────────────

const TYPE_MAP: Record<string, string> = {
  bold: 'messageEntityBold', italic: 'messageEntityItalic', underline: 'messageEntityUnderline', strikethrough: 'messageEntityStrike',
  code: 'messageEntityCode', blockquote: 'messageEntityBlockquote', url: 'messageEntityUrl', mention: 'messageEntityMention',
  hashtag: 'messageEntityHashtag',
};

/** Telegram entities → Eitaa TL objects (UTF-16 offsets are the same on both sides); unsupported types are dropped. */
export function toEitaaEntities(entities: MessageEntity[] | null | undefined): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const e of entities ?? []) {
    const base = { offset: e.offset, length: e.length };
    if (e.type === 'pre') out.push({ _: 'messageEntityPre', ...base, language: (e as any).language ?? '' });
    else if (e.type === 'text_link') out.push({ _: 'messageEntityTextUrl', ...base, url: (e as any).url });
    else if (TYPE_MAP[e.type]) out.push({ _: TYPE_MAP[e.type], ...base });
  }
  return out;
}
