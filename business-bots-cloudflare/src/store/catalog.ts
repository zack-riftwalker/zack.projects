import type { StoreApp } from '../apps';
import type { CustomerProduct, ProductGroup } from './db';
import type { MessageEntity } from 'grammy/types';
import type { ButtonStyle } from '../lib/markup';
import { buttonBudget, visibleLength } from '../lib/markup';
import { catalogLabel, escapeMarkdown, formatPrice } from './utils';

export interface CatalogEntry {
  /** group entries first show the group name; standalone products keep their own label */
  label: string;
  callback: string;
  /** button color: success while buyable, danger when unavailable */
  style: ButtonStyle;
  sortOrder: number;
  /** smallest product id in the entry (tie-breaker) */
  minId: number;
}

/**
 * The storefront list (SUPPLIER_PLAN.md §3.1): one entry per group with ≥ 1 active option, one per standalone
 * product. Sorted by sort_order, then the smallest member id.
 */
export function buildCatalogEntries(products: CustomerProduct[], groups: ProductGroup[]): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const p of products) {
    if (p.group_id == null) {
      entries.push({ label: catalogLabel(p) + (p.is_available !== 0 && hasCompareAt(p) ? ' 🔥' : ''), callback: 'cust_prod_' + p.id, style: p.is_available === 0 ? 'danger' : 'success', sortOrder: p.sort_order ?? 0, minId: p.id });
    }
  }
  for (const g of groups) {
    const options = products.filter((p) => p.group_id === g.id);
    if (options.length === 0) continue;
    const available = options.filter((p) => p.is_available !== 0);
    // the price lives in the group's table now, so the category button shows only the name
    const label = available.length === 0 ? '⛔️ ' + g.name + ' (ناموجود)' : g.name;
    entries.push({
      label, callback: 'cust_grp_' + g.id, style: available.length === 0 ? 'danger' : 'success', sortOrder: g.sort_order,
      minId: Math.min(...options.map((p) => p.id)),
    });
  }
  return entries.sort((a, b) => a.sortOrder - b.sortOrder || a.minId - b.minId);
}

export async function loadCatalogEntries(app: StoreApp): Promise<CatalogEntry[]> {
  const { products, groups } = await app.db.getCatalogData();
  return buildCatalogEntries(products, groups);
}

/** Options of a group in the order the customer chooses them: sort_order, duration, id. */
export function sortOptions(options: CustomerProduct[]): CustomerProduct[] {
  return [...options].sort((a, b) =>
    (a.sort_order ?? 0) - (b.sort_order ?? 0) || (a.duration_days ?? 0) - (b.duration_days ?? 0) || a.id - b.id);
}

/** round 4 (§9): a compare-at price counts only while it is higher than the price */
export function hasCompareAt(p: Pick<CustomerProduct, 'price' | 'compare_at_price'>): boolean {
  return typeof p.compare_at_price === 'number' && p.compare_at_price > p.price;
}

/** The price lines of a product message: «normal → special (N٪ off)» when a compare-at price applies, else today's one line. */
export function priceLines(p: Pick<CustomerProduct, 'price' | 'compare_at_price'>): string {
  if (!hasCompareAt(p)) return '💰 قیمت: ' + formatPrice(p.price) + ' تومان';
  const percent = Math.round((1 - p.price / p.compare_at_price!) * 100);
  return '💰 قیمت عادی: ' + formatPrice(p.compare_at_price!) + ' تومان\n' +
    '🔥 قیمت ویژه: ' + formatPrice(p.price) + ' تومان (' + percent.toLocaleString('fa-IR') + '٪ تخفیف)';
}

/** The strikethrough entity over the old price inside `prices` (the priceLines text placed at `base`), or null when no compare-at price applies. */
export function priceStrikeEntity(p: Pick<CustomerProduct, 'price' | 'compare_at_price'>, prices: string, base: number): MessageEntity | null {
  if (!hasCompareAt(p)) return null;
  const old = formatPrice(p.compare_at_price!) + ' تومان';
  return { type: 'strikethrough', offset: base + prices.indexOf(old), length: old.length };
}

export function optionButtonLabel(p: CustomerProduct): string {
  const label = p.option_label ?? p.name;
  return p.is_available === 0 ? '⛔️ ' + label + ' (ناموجود)' : label + '  |  ' + formatPrice(p.price) + ' ت' + (hasCompareAt(p) ? ' 🔥' : '');
}

/** The two buttons of an option's row in the group table: its label and its price (both open the product). */
export function optionRowLabels(p: CustomerProduct): { name: string; price: string } {
  const label = p.option_label ?? p.name;
  return p.is_available === 0
    ? { name: '⛔️ ' + label, price: 'ناموجود' }
    : { name: label, price: formatPrice(p.price) + ' تومان' + (hasCompareAt(p) ? ' 🔥' : '') };
}

/** True when the option's name fits its half of a 2-button table row; otherwise the row should be ONE full-width optionButtonLabel button. */
export function optionRowIsSplit(p: CustomerProduct): boolean {
  const l = optionRowLabels(p);
  return visibleLength(l.name) <= buttonBudget(2) && visibleLength(l.price) <= buttonBudget(2);
}

export const groupHeaderText = (name: string): string =>
  '📦 *' + escapeMarkdown(name) + '*\n\nلطفاً مدت/نوع را انتخاب کنید:\n👇 روی گزینه‌ی دلخواه بزنید تا جزئیات و قیمت را ببینید';
