/**
 * Warranty options (round 9). An option is the FULL price of a product WITH that warranty (Toman, typed by the owner);
 * «بدون گارانتی» is the product's own price and is never stored. Pure helpers: pricing, texts, admin input parsing.
 * The server always re-reads an option from the DB and checks it belongs to the product — a client price is never used.
 */
import { formatPrice, warrantyLengthText } from '../lib/time';
import type { CustomerProduct } from './db';

export interface WarrantyOption {
  id: number; product_id: number; days: number; price: number; is_recommended: number; sort_order: number;
}

export const WARRANTY_NONE_TITLE = 'بدون گارانتی';
export const WARRANTY_NONE_LINE = 'بدون تعویض پس از تحویل';
export const WARRANTY_GUIDE = 'ℹ️ اگر اکانت در مدت گارانتی مشکل پیدا کند، رایگان عوض می‌شود.';
export const MAX_WARRANTY_DAYS = 3650;
export const MAX_WARRANTY_PRICE = 1_000_000_000;

const FA = '۰۱۲۳۴۵۶۷۸۹';
const toLatinDigits = (s: string): string =>
  s.replace(/[۰-۹]/g, (d) => String(FA.indexOf(d))).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

/** «۳۰ روز گارانتی» (one day: «۲۴ ساعت گارانتی») */
export const warrantyTitle = (days: number): string => warrantyLengthText(days) + ' گارانتی';
/** «تعویض رایگان تا ۳۰ روز» */
export const warrantyLine = (days: number): string => 'تعویض رایگان تا ' + warrantyLengthText(days);
/** «🛡 گارانتی ۳۰ روزه» — the admin-facing tag */
export const warrantyTag = (days: number): string => '🛡 گارانتی ' + (days === 1 ? '۲۴ ساعته' : warrantyLengthText(days).replace(' روز', ' روزه'));

/** Options in display order: sort_order, then days. */
export function sortWarranties<T extends Pick<WarrantyOption, 'days' | 'sort_order'>>(options: T[]): T[] {
  return [...options].sort((a, b) => a.sort_order - b.sort_order || a.days - b.days);
}

/** The option a customer finds preselected: the recommended one (the first, should two be marked), else none (null = «بدون گارانتی»). */
export function defaultWarrantyId(options: WarrantyOption[]): number | null {
  return sortWarranties(options).find((o) => o.is_recommended === 1)?.id ?? null;
}

/** A client-sent option id → the option, only when it belongs to `productId`; anything else → undefined. */
export function findWarranty(options: WarrantyOption[], productId: number, id: unknown): WarrantyOption | undefined {
  const n = typeof id === 'number' ? id : typeof id === 'string' && /^\d{1,9}$/.test(id) ? Number(id) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  return options.find((o) => o.id === n && o.product_id === productId);
}

/**
 * The product as it is priced for this purchase: with an option, its price replaces the product price and the
 * compare-at (a struck-through «normal price») no longer applies. Discount codes then work on this total.
 */
export function pricedProduct<T extends Pick<CustomerProduct, 'price' | 'compare_at_price'>>(p: T, option: Pick<WarrantyOption, 'price'> | null | undefined): T {
  return option ? { ...p, price: option.price, compare_at_price: null } : p;
}

/** The price before any discount code: the option's full price, else the product's own price. */
export const unitPrice = (p: Pick<CustomerProduct, 'price'>, option: Pick<WarrantyOption, 'price'> | null | undefined): number =>
  option ? option.price : p.price;

/**
 * Admin input «30 2490000» (days, price; Persian digits and «٬ , ،» separators accepted).
 * Returns null on anything else; days 1..3650, price ≥ 1.
 */
export function parseWarrantyInput(text: string): { days: number; price: number } | null {
  const clean = toLatinDigits(String(text ?? '')).replace(/[٬,،_]/g, '').trim();
  const m = /^(\d{1,4})[\s:|\-—]+(\d{1,10})$/.exec(clean);
  if (!m) return null;
  const days = Number(m[1]);
  const price = Number(m[2]);
  if (days < 1 || days > MAX_WARRANTY_DAYS || price < 1 || price > MAX_WARRANTY_PRICE) return null;
  return { days, price };
}

/** One admin list line: «۳۰ روز — ۲٬۴۹۰٬۰۰۰ ت ⭐» */
export const warrantyAdminLine = (o: Pick<WarrantyOption, 'days' | 'price' | 'is_recommended'>): string =>
  warrantyLengthText(o.days) + ' — ' + formatPrice(o.price) + ' ت' + (o.is_recommended === 1 ? ' ⭐ پیشنهادی' : '');
