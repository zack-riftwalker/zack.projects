/**
 * Eitaa mini app JSON API (MINIAPP_PLAN.md §2). Reads the store (STORE_DB) only — it never creates or changes
 * orders, products or settings. A receipt goes to the owner exactly like an Eitaa chat receipt (MONSHI_DB message row
 * + notifyAdmin with the photo).
 */
import { InputFile } from 'grammy';
import { CLOSED_TEXT, isClosed } from '../lib/closure';
import { createApps, type Apps, type Deps } from '../apps';
import type { Env } from '../env';
import { formatJalaliLong, formatPrice, tehranDateTimeString, utcIsoNow, warrantyLengthText } from '../lib/time';
import { hasCompareAt } from '../store/catalog';
import { notifyAdmin } from '../monshi/handlers/business';
import { EITAA_BCID, eitaaChatId } from '../monshi/eitaa/client';
import { menuNumberOf, orderCatalogRows } from '../monshi/eitaa/menu';
import { displayName, validateInitData, type EitaaWebAppUser } from './initData';
import { hitLimit } from './rateLimit';
import { entitiesToHtml } from './richText';
import { matchBrand } from './brands';
import { supportUsername } from './support';
import { findWarranty, pricedProduct, sortWarranties, warrantyTag, type WarrantyOption } from '../store/warranty';

export const STORE_NAME = 'مای آکادمی';
export const API_PREFIX = '/miniapp/api/';
export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;
/** per Eitaa user (counted in MONSHI_DB) */
export const RECEIPTS_PER_HOUR = 5;
export const RECEIPTS_PER_DAY = 20;
/** per IP (best effort, see rateLimit.ts) */
export const IP_RECEIPTS_PER_HOUR = 20;
export const IP_CHECKOUTS_PER_HOUR = 60;
/** product photos fetched from Telegram (cache misses) per IP: each one is a getFile + a download on the store bot's token */
export const IP_PHOTO_FETCHES_PER_HOUR = 100;
/** how long a terms acceptance (checkout) stays usable for its receipt */
const ACCEPT_MAX_AGE_MS = 24 * 3600 * 1000;
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const CATALOG_MAX_AGE = 60;

export const MSG = {
  noStore: 'فروشگاه فعلاً در دسترس نیست؛ کمی بعد دوباره امتحان کنید.',
  noOrdering: 'خرید داخل برنامک فعلاً فعال نیست؛ لطفاً از چت پشتیبانی خرید کنید.',
  badAuth: 'نشست شما معتبر نیست؛ برنامک را ببندید و دوباره از داخل ایتا باز کنید.',
  noProduct: 'این محصول پیدا نشد؛ فهرست را تازه کنید.',
  unavailable: 'این محصول فعلاً ناموجود است.',
  noCard: 'اطلاعات پرداخت هنوز ثبت نشده؛ لطفاً از پشتیبانی بپرسید.',
  noReceipt: 'ارسال رسید از برنامک فعلاً ممکن نیست؛ لطفاً رسید را در چت پشتیبانی بفرستید.',
  tooBig: 'حجم عکس بیشتر از ۵ مگابایت است؛ لطفاً عکس کوچک‌تری بفرستید.',
  notImage: 'فقط عکس (JPG، PNG یا WebP) قابل ارسال است.',
  badAccept: 'زمان تأیید شرایط گذشته است؛ لطفاً دوباره از صفحه‌ی محصول اقدام کنید.',
  rateUser: 'تعداد رسیدهای ارسالی زیاد است؛ لطفاً کمی بعد دوباره امتحان کنید یا در چت پشتیبانی پیام بدهید.',
  rateIp: 'درخواست‌ها زیاد است؛ لطفاً چند دقیقه بعد دوباره امتحان کنید.',
  notDelivered: 'ارسال رسید ناموفق بود؛ لطفاً دوباره تلاش کنید یا رسید را در چت پشتیبانی بفرستید.',
  badRequest: 'درخواست نامعتبر است.',
  badWarranty: 'این گزینه‌ی گارانتی دیگر معتبر نیست؛ صفحه‌ی محصول را تازه کنید.',
  server: 'خطای غیرمنتظره‌ای رخ داد؛ لطفاً دوباره تلاش کنید.',
  notFound: 'پیدا نشد.',
} as const;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
}
const fail = (status: number, error: string) => json({ ok: false, error }, status);

const cleanName = (name: string): string => name.replace(/^[‏‎]+/, '');
const clientIp = (req: Request): string => req.headers.get('CF-Connecting-IP') || 'unknown';

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** a short, stable version for a photo URL: the URL changes when the product photo changes */
export const photoVersion = async (fileId: string): Promise<string> => (await sha256Hex('photo:' + fileId)).slice(0, 12);

function edgeCache(): Cache | null {
  const c = (globalThis as any).caches?.default;
  return c && typeof c.match === 'function' ? (c as Cache) : null;
}

// ─── catalog ─────────────────────────────────────────────────────────────────

export interface CatalogProduct {
  id: number; name: string; group: number | null; option: string | null;
  price: number; compareAt: number | null; discount: number | null; available: boolean;
  duration: string | null; warranty: string | null; photo: string | null; terms: string; number: number | null;
  /** category id: «g<groupId>» for a store group, «b-<brand>» otherwise; brand = icon/tint key; icon = brand icon URL */
  cat: string; brand: string; icon: string | null;
  /** warranty options (round 9): the FULL price with each; «بدون گارانتی» is `price`. [] = none */
  warranties: { id: number; days: number; price: number; recommended: boolean }[];
}

export interface CatalogCategory { id: string; name: string; brand: string; icon: string | null; count: number }

export async function buildCatalog(apps: Apps, defer: (p: Promise<unknown>) => void) {
  const store = apps.store!;
  const rows = orderCatalogRows(await store.db.getEitaaProducts());
  const groups: { id: number; name: string }[] = [];
  const categories: CatalogCategory[] = [];
  const products: CatalogProduct[] = [];
  const warranties = await store.db.getAllWarranties();
  for (const p of rows) {
    if (p.group_id != null && !groups.some((g) => g.id === p.group_id)) groups.push({ id: p.group_id, name: p.group_name ?? '' });
    // the owner's store groups win; otherwise the brand the name mentions (MINIAPP brand categories)
    const brand = matchBrand(p.group_id != null ? (p.group_name ?? '') + ' ' + p.name : p.name);
    const cat = p.group_id != null
      ? { id: 'g' + p.group_id, name: p.group_name || brand.name }
      : { id: 'b-' + brand.key, name: brand.name };
    const known = categories.find((c) => c.id === cat.id);
    if (known) known.count++;
    else categories.push({ ...cat, brand: brand.key, icon: brand.icon, count: 1 });
    const sale = hasCompareAt(p);
    products.push({
      id: p.id,
      name: cleanName(p.name),
      group: p.group_id ?? null,
      option: p.option_label ?? null,
      price: p.price,
      compareAt: sale ? p.compare_at_price! : null,
      discount: sale ? Math.round((1 - p.price / p.compare_at_price!) * 100) : null,
      available: p.is_available !== 0,
      duration: p.duration_days ? warrantyLengthText(p.duration_days) : null,
      warranty: p.warranty_days ? warrantyLengthText(p.warranty_days) : null,
      photo: p.photo_file_id ? API_PREFIX + 'photo/' + p.id + '?v=' + (await photoVersion(p.photo_file_id)) : null,
      terms: entitiesToHtml(p.terms_text, p.terms_entities),
      // the number the chat menu uses («خرید N»)
      number: menuNumberOf(rows, p) ?? null,
      cat: cat.id,
      brand: brand.key,
      icon: brand.icon,
      warranties: sortWarranties(warranties.filter((w) => w.product_id === p.id)).map((w) => ({ id: w.id, days: w.days, price: w.price, recommended: w.is_recommended === 1 })),
    });
  }
  // «سایر» (no brand) last; the rest keep catalog order
  categories.sort((a, b) => Number(a.id === 'b-other') - Number(b.id === 'b-other'));
  return {
    ok: true as const,
    store: STORE_NAME,
    ordering: !!apps.env.EITAA_APP_TOKEN,
    support: await supportUsername(apps, defer),
    groups,
    categories,
    products,
  };
}

async function catalog(req: Request, apps: Apps, ctx: ExecutionContext): Promise<Response> {
  if (!apps.store) return fail(503, MSG.noStore);
  const cache = edgeCache();
  const key = new URL(API_PREFIX + 'catalog', req.url).toString();
  if (cache) {
    const hit = await cache.match(key).catch(() => undefined);
    if (hit) return hit;
  }
  const body = await buildCatalog(apps, (p) => ctx.waitUntil(p));
  const res = json(body, 200, { 'Cache-Control': 'public, max-age=' + CATALOG_MAX_AGE });
  if (cache) ctx.waitUntil(cache.put(key, res.clone()).catch(() => undefined));
  return res;
}

// ─── product photo ───────────────────────────────────────────────────────────

/** JPEG / PNG / WebP from the first bytes; null = not one of them */
export function sniffImage(b: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

async function photo(req: Request, apps: Apps, ctx: ExecutionContext, id: number): Promise<Response> {
  const store = apps.store;
  if (!store) return fail(404, MSG.notFound);
  const asked = new URL(req.url).searchParams.get('v') ?? '';
  const cache = edgeCache();
  const keyFor = (v: string) => new URL(API_PREFIX + 'photo/' + id + '?v=' + v, req.url).toString();
  if (cache && /^[0-9a-f]{12}$/.test(asked)) {
    const hit = await cache.match(keyFor(asked)).catch(() => undefined);
    if (hit) return hit;
  }
  const p = await store.db.getCustomerProductById(id);
  if (!p || p.is_active !== 1 || !p.photo_file_id) return fail(404, MSG.notFound);
  const version = await photoVersion(p.photo_file_id);
  const current = asked === version;
  // a missing or made-up ?v= must not cost a Telegram download each time: serve the cached current version
  if (cache && !current) {
    const hit = await cache.match(keyFor(version)).catch(() => undefined);
    if (hit) {
      const out = new Response(hit.body, hit);
      out.headers.set('Cache-Control', 'public, max-age=300');
      return out;
    }
  }
  if (!(await hitLimit('photo:' + clientIp(req), IP_PHOTO_FETCHES_PER_HOUR, 3600, apps.now().getTime()))) return fail(429, MSG.rateIp);
  let bytes: Uint8Array;
  try {
    const f = await store.api.getFile(p.photo_file_id);
    if (!f.file_path) throw new Error('no file_path');
    apps.budget.take();
    const res = await apps.fetch('https://api.telegram.org/file/bot' + store.cfg.token + '/' + f.file_path);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (err: any) {
    // never echo the error: it may contain the bot token (file URL)
    console.warn('⚠️ [MiniApp] product photo ' + id + ' failed:', String(err?.message ?? err).replace(/bot\d+:[\w-]+/g, 'bot***'));
    return fail(502, MSG.server);
  }
  const type = sniffImage(bytes);
  if (!type || bytes.length > PHOTO_MAX_BYTES) return fail(404, MSG.notFound);
  const res = new Response(bytes, {
    headers: {
      'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
      // the versioned URL never changes content; an old or missing version is served briefly
      'Cache-Control': current ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
    },
  });
  if (cache) {
    // always stored under the current version's key (immutable), whatever ?v= was asked
    const stored = current ? res.clone() : new Response(bytes, { headers: { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=31536000, immutable' } });
    ctx.waitUntil(cache.put(keyFor(version), stored).catch(() => undefined));
  }
  return res;
}

// ─── request bodies ──────────────────────────────────────────────────────────

/**
 * The request body, read up to `cap` bytes; null when it is larger. Content-Length alone can't be trusted (a chunked
 * upload has none), and req.formData() would buffer whatever arrives — up to the platform's request limit.
 */
export async function readBodyCapped(req: Request, cap: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.byteLength; }
  return out;
}

// ─── signed actions ──────────────────────────────────────────────────────────

async function hmacHex(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode('miniapp-accept:' + key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data)));
  return [...sig].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** «user.product.price.ms.sig»: proves which price the customer saw and when they accepted the terms */
export async function signAcceptance(appToken: string, userId: number, productId: number, price: number, ms: number, warrantyDays = 0): Promise<string> {
  const data = [userId, productId, price, ms, ...(warrantyDays > 0 ? [warrantyDays] : [])].join('.');
  return data + '.' + (await hmacHex(appToken, data));
}

export async function readAcceptance(appToken: string, token: string, userId: number, productId: number, nowMs: number): Promise<{ price: number; ms: number; warrantyDays: number } | null> {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?\.([0-9a-f]{64})$/.exec(token ?? '');
  if (!m || Number(m[1]) !== userId || Number(m[2]) !== productId) return null;
  const expected = await hmacHex(appToken, [m[1], m[2], m[3], m[4], ...(m[5] ? [m[5]] : [])].join('.'));
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= expected.charCodeAt(i) ^ m[6].charCodeAt(i);
  const ms = Number(m[4]);
  if (diff !== 0 || nowMs - ms > ACCEPT_MAX_AGE_MS || ms - nowMs > 5 * 60 * 1000) return null;
  return { price: Number(m[3]), ms, warrantyDays: m[5] ? Number(m[5]) : 0 };
}

async function authenticate(req: Request, apps: Apps): Promise<EitaaWebAppUser | Response> {
  const token = apps.env.EITAA_APP_TOKEN;
  if (!token) return fail(503, MSG.noOrdering);
  const r = await validateInitData(req.headers.get('X-Eitaa-Init-Data'), token, Math.floor(apps.now().getTime() / 1000));
  if (!r.ok) {
    console.warn('🔒 [MiniApp] rejected initData: ' + r.reason);
    return fail(401, MSG.badAuth);
  }
  return r.user;
}

const jalaliAt = (ms: number): string => formatJalaliLong(tehranDateTimeString(new Date(ms)));

async function checkout(req: Request, apps: Apps): Promise<Response> {
  const user = await authenticate(req, apps);
  if (user instanceof Response) return user;
  const now = apps.now().getTime();
  if (!(await hitLimit('checkout:' + clientIp(req), IP_CHECKOUTS_PER_HOUR, 3600, now))) return fail(429, MSG.rateIp);
  const store = apps.store;
  if (!store) return fail(503, MSG.noStore);
  let productId = NaN;
  let warrantyId: unknown = null;
  try {
    const raw = await req.text();
    if (raw.length > 2048) return fail(400, MSG.badRequest);
    const body = JSON.parse(raw);
    productId = Number(body?.productId);
    warrantyId = body?.warrantyId ?? null;
  } catch {
    return fail(400, MSG.badRequest);
  }
  if (!Number.isSafeInteger(productId) || productId <= 0) return fail(400, MSG.badRequest);
  const p = await store.db.getCustomerProductById(productId);
  if (!p || p.is_active !== 1) return fail(404, MSG.noProduct);
  if (p.is_available === 0) return fail(409, MSG.unavailable);
  const card = await store.db.getStoreSettings();
  if (!card?.card_number) return fail(503, MSG.noCard);
  // the warranty option is chosen by id only: its price comes from the DB, and it must belong to this product
  let warranty: WarrantyOption | undefined;
  if (warrantyId !== null && warrantyId !== 0) {
    warranty = findWarranty(await store.db.getWarranties(p.id), p.id, warrantyId);
    if (!warranty) return fail(400, MSG.badWarranty);
  }
  const total = pricedProduct(p, warranty).price;
  const acceptToken = await signAcceptance(apps.env.EITAA_APP_TOKEN!, user.id, p.id, total, now, warranty?.days ?? 0);
  console.log('🛒 [MiniApp] checkout: Eitaa user ' + user.id + ' → product ' + p.id + (warranty ? ' (warranty ' + warranty.days + 'd)' : ''));
  return json({
    ok: true,
    product: { id: p.id, name: cleanName(p.name), price: total, ...(warranty ? { warrantyDays: warranty.days } : {}) },
    card: { number: card.card_number, holder: card.card_holder_name || null },
    acceptedAt: new Date(now).toISOString(),
    acceptedText: jalaliAt(now),
    acceptToken,
  });
}

async function receipt(req: Request, apps: Apps): Promise<Response> {
  const user = await authenticate(req, apps);
  if (user instanceof Response) return user;
  const monshi = apps.monshi;
  if (!monshi) return fail(503, MSG.noReceipt);
  const now = apps.now().getTime();
  const declared = Number(req.headers.get('Content-Length') ?? 0);
  if (declared > MAX_RECEIPT_BYTES + 64 * 1024) return fail(413, MSG.tooBig);
  if (!(await hitLimit('receipt:' + clientIp(req), IP_RECEIPTS_PER_HOUR, 3600, now))) return fail(429, MSG.rateIp);

  let form: FormData;
  try {
    const body = await readBodyCapped(req, MAX_RECEIPT_BYTES + 64 * 1024);
    if (!body) return fail(413, MSG.tooBig);
    form = await new Response(body, { headers: { 'Content-Type': req.headers.get('Content-Type') ?? '' } }).formData();
  } catch {
    return fail(400, MSG.badRequest);
  }
  const productId = Number(form.get('productId'));
  const file = form.get('photo');
  if (!Number.isSafeInteger(productId) || productId <= 0 || !file || typeof file === 'string') return fail(400, MSG.badRequest);
  if ((file as Blob).size > MAX_RECEIPT_BYTES) return fail(413, MSG.tooBig);
  const bytes = new Uint8Array(await (file as Blob).arrayBuffer());
  if (bytes.length > MAX_RECEIPT_BYTES) return fail(413, MSG.tooBig);
  const type = sniffImage(bytes);
  if (!type) return fail(415, MSG.notImage);
  const accepted = await readAcceptance(apps.env.EITAA_APP_TOKEN!, String(form.get('acceptToken') ?? ''), user.id, productId, now);
  if (!accepted) return fail(400, MSG.badAccept);

  const chatId = eitaaChatId(user.id);
  const counts = await monshi.db.countMiniappReceipts(chatId, EITAA_BCID, utcIsoNow(new Date(now - 3600 * 1000)), utcIsoNow(new Date(now - 24 * 3600 * 1000)));
  if (counts.hour >= RECEIPTS_PER_HOUR || counts.day >= RECEIPTS_PER_DAY) {
    console.warn('🚦 [MiniApp] receipt rate limit: Eitaa user ' + user.id);
    return fail(429, MSG.rateUser);
  }

  // the product's name for the owner (read only); a product removed since checkout still has its receipt forwarded
  const p = apps.store ? await apps.store.db.getCustomerProductById(productId) : undefined;
  const productName = p ? cleanName(p.name) : 'محصول #' + productId;
  const name = displayName(user);
  const warrantyText = accepted.warrantyDays ? warrantyTag(accepted.warrantyDays) : '';
  const reason = '🧾 رسید پرداخت (برنامک) · ' + productName + (warrantyText ? ' · ' + warrantyText : '') + ' · ' + formatPrice(accepted.price) + ' تومان';
  const lines = [
    '📜 شرایط را پذیرفته: ' + jalaliAt(accepted.ms),
    '👤 ایتا: ' + name + ' · ' + user.id,
    ...(warrantyText ? [warrantyText] : []),
  ];
  // the price the customer saw is signed in the token; with a warranty it is that option's price, not the product's
  if (p && accepted.warrantyDays) {
    const now_ = (await apps.store!.db.getWarranties(productId)).find((o) => o.days === accepted.warrantyDays);
    if (!now_ || now_.price !== accepted.price) lines.push('⚠️ قیمت فعلی این گارانتی: ' + (now_ ? formatPrice(now_.price) + ' تومان' : 'حذف شده'));
  }
  if (p && !accepted.warrantyDays && p.price !== accepted.price) lines.push('⚠️ قیمت فعلی محصول: ' + formatPrice(p.price) + ' تومان');
  const text = lines.join('\n');

  const { customer } = await monshi.db.touchCustomer(chatId, name);
  // negative id: never collides with a real Eitaa message id; it also marks the row as a mini app receipt
  const msgId = -(now * 1000 + Math.floor(Math.random() * 1000));
  const rowId = await monshi.db.saveMessage(chatId, msgId, 'in', 'photo', '🧾 رسید از برنامک · ' + productName + '\n' + text, EITAA_BCID);
  const ext = type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
  const delivered = await notifyAdmin(monshi, { id: user.id, first_name: name, username: user.username }, chatId, 'photo', text, reason, customer, [], new InputFile(bytes, 'receipt.' + ext));
  if (!delivered) {
    if (rowId) await monshi.db.deleteMessageRow(rowId).catch(() => {});
    console.error('❌ [MiniApp] receipt from Eitaa user ' + user.id + ' reached no staff account');
    return fail(502, MSG.notDelivered);
  }
  console.log('🧾 [MiniApp] receipt forwarded: Eitaa user ' + user.id + ' → product ' + productId);
  return json({ ok: true, receivedAt: new Date(now).toISOString(), receivedText: jalaliAt(now) });
}

// ─── router ──────────────────────────────────────────────────────────────────

export async function handleApi(req: Request, env: Env, ctx: ExecutionContext, deps: Deps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.slice(API_PREFIX.length);
  const apps = createApps(env, deps);
  try {
    if (path === 'catalog' && (req.method === 'GET' || req.method === 'HEAD')) return await catalog(req, apps, ctx);
    const ph = /^photo\/(\d{1,9})$/.exec(path);
    if (ph && (req.method === 'GET' || req.method === 'HEAD')) return await photo(req, apps, ctx, Number(ph[1]));
    if ((path === 'checkout' || path === 'receipt') && req.method === 'POST' && isClosed(apps.now())) return fail(503, CLOSED_TEXT);
    if (path === 'checkout' && req.method === 'POST') return await checkout(req, apps);
    if (path === 'receipt' && req.method === 'POST') return await receipt(req, apps);
    return fail(404, MSG.notFound);
  } catch (err: any) {
    console.error('❌ [MiniApp] ' + req.method + ' ' + url.pathname + ' failed:', err?.message ?? err);
    return fail(500, MSG.server);
  }
}
