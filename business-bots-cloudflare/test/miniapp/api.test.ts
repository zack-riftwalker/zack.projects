import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, OWNER, SECRET, type TestEnv } from '../helpers/env';
import { one, q, seedCard, seedProduct } from '../helpers/seed';
import { eUser, fakeEitaa } from '../helpers/fakeEitaa';
import { signInitData } from '../../src/miniapp/initData';
import { loadEitaaProducts, menuNumberOf } from '../../src/monshi/eitaa/menu';
import { IP_PHOTO_FETCHES_PER_HOUR, MAX_RECEIPT_BYTES, photoVersion, RECEIPTS_PER_HOUR, signAcceptance } from '../../src/miniapp/api';
import { resetRateLimits } from '../../src/miniapp/rateLimit';
import { refreshSupportUsername, SUPPORT_STATE_KEY } from '../../src/miniapp/support';
import { CSP } from '../../src/miniapp';

const APP_TOKEN = 'eitaa-app-token';
const USER = { id: 279058397, first_name: 'مهدی', last_name: 'هاشمی' };
const BASE = 'https://bots.example.test';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3, 4, 5]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);

const waits: Promise<unknown>[] = [];
const ctx: any = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {} };

function env(opts: Parameters<typeof makeTestEnv>[0] & { token?: boolean } = {}): TestEnv {
  const t = makeTestEnv(opts);
  if (opts.token !== false) t.env.EITAA_APP_TOKEN = APP_TOKEN;
  return t;
}

async function initData(user: Record<string, unknown> = USER, authDate = Math.floor(Date.now() / 1000), token = APP_TOKEN): Promise<string> {
  const f = { auth_date: String(authDate), chat_type: 'private', user: JSON.stringify(user) };
  return new URLSearchParams({ ...f, hash: await signInitData(f, token) }).toString();
}

const get = (t: TestEnv, path: string, headers: Record<string, string> = {}) => t.worker.fetch(new Request(BASE + path, { headers }), t.env, ctx);

async function checkout(t: TestEnv, productId: number, init?: string, ip = '1.1.1.1') {
  return t.worker.fetch(new Request(BASE + '/miniapp/api/checkout', {
    method: 'POST', body: JSON.stringify({ productId }),
    headers: { 'Content-Type': 'application/json', 'X-Eitaa-Init-Data': init ?? (await initData()), 'CF-Connecting-IP': ip },
  }), t.env, ctx);
}

async function receipt(t: TestEnv, fields: { productId: number; acceptToken?: string; bytes?: Uint8Array; type?: string; init?: string; ip?: string }) {
  const form = new FormData();
  form.append('productId', String(fields.productId));
  form.append('acceptToken', fields.acceptToken ?? '');
  form.append('acceptedAt', new Date().toISOString());
  form.append('photo', new File([fields.bytes ?? JPEG], 'r.jpg', { type: fields.type ?? 'image/jpeg' }));
  return t.worker.fetch(new Request(BASE + '/miniapp/api/receipt', {
    method: 'POST', body: form, headers: { 'X-Eitaa-Init-Data': fields.init ?? (await initData()), 'CF-Connecting-IP': fields.ip ?? '2.2.2.2' },
  }), t.env, ctx);
}

const STORE_TABLES = (t: TestEnv) => q(t.storeDb, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name as string);
function storeSnapshot(t: TestEnv): Record<string, number> {
  return Object.fromEntries(STORE_TABLES(t).map((n) => [n, one(t.storeDb, `SELECT COUNT(*) AS n FROM "${n}"`).n]));
}
const storeWrites = (t: TestEnv) => t.storeDb.log.filter((s) => /^\s*(insert|update|delete|replace|create|alter|drop)\b/i.test(s));

function seedCatalog(t: TestEnv) {
  q(t.storeDb, "INSERT INTO product_groups (id, name, sort_order) VALUES (1, 'جی‌پی‌تی', 5)");
  q(t.storeDb, `INSERT INTO customer_products (name, price, sort_order, group_id, option_label, duration_days, warranty_days, is_available, is_active, compare_at_price, terms_text, terms_entities, photo_file_id) VALUES
    ('‏بی', 200000, 1, NULL, NULL, 1, 1, 1, 1, NULL, NULL, NULL, NULL),
    ('آ', 300000, 9, NULL, NULL, NULL, NULL, 0, 1, NULL, NULL, NULL, NULL),
    ('GPT — 3', 900000, 0, 1, '3', 90, 30, 1, 1, 1000000, '<b>x</b> click here', '[{"type":"bold","offset":0,"length":3},{"type":"text_link","offset":9,"length":5,"url":"javascript:alert(1)"}]', 'PHOTO-1'),
    ('GPT — 1', 400000, 0, 1, '1', 30, NULL, 1, 1, NULL, NULL, NULL, NULL),
    ('Dead', 1, 0, NULL, NULL, NULL, NULL, 1, 0, NULL, NULL, NULL, NULL)`);
}

beforeEach(() => {
  resetRateLimits();
  waits.length = 0;
});

describe('routes', () => {
  it('serves the page at /miniapp/ and /miniapp without a redirect, with CSP and no-cache', async () => {
    const t = env();
    for (const path of ['/miniapp/', '/miniapp', '/miniapp/index.html']) {
      const r = await get(t, path);
      expect(r.status, path).toBe(200);
      expect(r.headers.get('Location')).toBeNull();
      expect(r.headers.get('Content-Type')).toContain('text/html');
      expect(r.headers.get('Content-Security-Policy')).toBe(CSP);
      expect(r.headers.get('Cache-Control')).toBe('no-cache');
      const html = await r.text();
      expect(html).toContain('https://developer.eitaa.com/eitaa-web-app.js');
      expect(html.indexOf('eitaa-web-app.js')).toBeLessThan(html.indexOf('/miniapp/js/app.js'));
    }
    const css = await get(t, '/miniapp/app.css');
    expect(css.status).toBe(200);
    expect(css.headers.get('Cache-Control')).toContain('max-age=300');
    expect((await get(t, '/miniapp/fonts/Estedad-Regular.woff2')).headers.get('Cache-Control')).toContain('max-age=2592000');
    expect((await get(t, '/miniapp/missing.js')).status).toBe(404);
    expect((await get(t, '/miniapp/../wrangler.toml')).status).toBe(404);
    expect((await t.worker.fetch(new Request(BASE + '/miniapp/', { method: 'POST' }), t.env, ctx)).status).toBe(405);
  });

  it('every file of miniapp/public is served from the bundle, byte for byte, with its type, ETag and 304', async () => {
    const t = env();
    const font = await get(t, '/miniapp/fonts/Estedad-Bold.woff2');
    expect(font.headers.get('Content-Type')).toBe('font/woff2');
    expect(new Uint8Array(await font.arrayBuffer())).toEqual(new Uint8Array(readFileSync(join(__dirname, '../../miniapp/public/fonts/Estedad-Bold.woff2'))));
    const logo = await get(t, '/miniapp/brand/logo.webp');
    expect(logo.headers.get('Content-Type')).toBe('image/webp');
    expect(logo.headers.get('Cache-Control')).toBe('public, max-age=2592000');
    expect(new Uint8Array(await logo.arrayBuffer())).toEqual(new Uint8Array(readFileSync(join(__dirname, '../../miniapp/public/brand/logo.webp'))));
    const js = await get(t, '/miniapp/js/app.js');
    expect(js.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(await js.text()).toBe(readFileSync(join(__dirname, '../../miniapp/public/js/app.js'), 'utf8'));
    const etag = js.headers.get('ETag')!;
    expect(etag).toMatch(/^"[0-9a-f]{20}"$/);
    const again = await get(t, '/miniapp/js/app.js', { 'If-None-Match': 'W/' + etag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect((await get(t, '/miniapp/js/app.js', { 'If-None-Match': '"other"' })).status).toBe(200);
    const head = await t.worker.fetch(new Request(BASE + '/miniapp/', { method: 'HEAD' }), t.env, ctx);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect((await get(t, '/miniapp/fonts/OFL.txt')).headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect((await get(t, '/miniapp/toString')).status).toBe(404);
    expect((await get(t, '/miniapp/__proto__')).status).toBe(404);
  });

  it('the bundled module is up to date with miniapp/public (run `npm run build:miniapp`)', async () => {
    // @ts-ignore — plain .mjs build script
    const { renderAssetsModule } = await import('../../scripts/build-miniapp-assets.mjs');
    const current = readFileSync(join(__dirname, '../../src/miniapp/assets.generated.ts'), 'utf8');
    expect(current === renderAssetsModule(), 'src/miniapp/assets.generated.ts is stale: run `npm run build:miniapp`').toBe(true);
  });

  it('the rest of the Worker is unchanged; nothing outside /miniapp is served', async () => {
    const t = env();
    expect(await (await get(t, '/health')).text()).toBe('ok');
    for (const path of ['/', '/index.html', '/app.css', '/brand/logo.webp', '/miniappx', '/miniapp.css']) expect((await get(t, path)).status, path).toBe(404);
    // webhooks still require the secret, and still work with it
    expect((await t.worker.fetch(new Request(BASE + '/tg/store', { method: 'POST', body: '{}' }), t.env, ctx)).status).toBe(401);
    const ok = await t.worker.fetch(new Request(BASE + '/tg/store', { method: 'POST', body: '{"update_id":1}', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET } }), t.env, ctx);
    expect(ok.status).toBe(200);
  });

  it('wrangler.toml has no [assets] block (static-assets upload is not available in the deploy environment)', () => {
    expect(readFileSync(join(__dirname, '../../wrangler.toml'), 'utf8')).not.toMatch(/^\s*\[assets\]/m);
  });

  it('unknown API paths and methods are JSON 404s', async () => {
    const t = env();
    const r = await get(t, '/miniapp/api/nothing');
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ ok: false });
    expect((await get(t, '/miniapp/api/checkout')).status).toBe(404);
  });
});

describe('GET /miniapp/api/catalog', () => {
  it('products in the chat-menu order with its «خرید N» numbers; inactive hidden; no card number; escaped terms', async () => {
    const t = env();
    seedCard(t);
    seedCatalog(t);
    const r = await get(t, '/miniapp/api/catalog');
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('public, max-age=60');
    const raw = await r.text();
    expect(raw).not.toContain('6037123412341234');
    expect(raw).not.toContain('Ali Test');
    expect(raw).not.toContain('PHOTO-1'); // the Telegram file id stays private
    const body = JSON.parse(raw);
    const menu = (await loadEitaaProducts(t.apps().monshi!))!;
    expect(body.products.map((p: any) => p.id)).toEqual(menu.map((p) => p.id));
    expect(body.products.map((p: any) => p.name)).toEqual(['بی', 'GPT — 1', 'GPT — 3', 'آ']);
    expect(body.products.map((p: any) => p.number)).toEqual(menu.map((p) => menuNumberOf(menu, p) ?? null));
    expect(body.products.map((p: any) => p.number)).toEqual([1, 2, 3, null]);
    expect(body.products.some((p: any) => p.name === 'Dead')).toBe(false);
    expect(body.groups).toEqual([{ id: 1, name: 'جی‌پی‌تی' }]);
    expect(body).toMatchObject({ ok: true, store: 'مای آکادمی', ordering: true, support: null });
    const gpt3 = body.products[2];
    expect(gpt3).toMatchObject({ group: 1, option: '3', price: 900000, compareAt: 1000000, discount: 10, available: true, duration: '۹۰ روز', warranty: '۳۰ روز' });
    expect(gpt3.photo).toBe('/miniapp/api/photo/' + gpt3.id + '?v=' + (await photoVersion('PHOTO-1')));
    expect(gpt3.terms).toBe('<b>&lt;b&gt;</b>x&lt;/b&gt; click here');
    expect(gpt3.terms).not.toContain('javascript');
    expect(body.products[0]).toMatchObject({ duration: '۲۴ ساعت', warranty: '۲۴ ساعت', compareAt: null, discount: null, photo: null, terms: '' });
    expect(body.products[3]).toMatchObject({ available: false });
  });

  it('ordering is off without EITAA_APP_TOKEN; the support username comes from EITAA_SUPPORT_USERNAME', async () => {
    const t = env({ token: false });
    t.env.EITAA_SUPPORT_USERNAME = '@mai_support';
    seedProduct(t);
    const body: any = await (await get(t, '/miniapp/api/catalog')).json();
    expect(body).toMatchObject({ ok: true, ordering: false, support: 'mai_support' });
  });

  it('no store configured → 503 with a Persian message', async () => {
    const t = env({ store: false });
    const r = await get(t, '/miniapp/api/catalog');
    expect(r.status).toBe(503);
    expect((await r.json() as any).error).toMatch(/فروشگاه/);
  });

  it('reads only: no write to the store database', async () => {
    const t = env();
    seedCatalog(t);
    const before = storeSnapshot(t);
    t.storeDb.log.length = 0;
    await get(t, '/miniapp/api/catalog');
    expect(storeWrites(t)).toEqual([]);
    expect(storeSnapshot(t)).toEqual(before);
  });
});

describe('support username', () => {
  it('read once from the logged-in Eitaa account (users.getFullUser self), cached in monshi app_state', async () => {
    const e = fakeEitaa();
    const t = env({ fetch: e.fetch });
    seedProduct(t);
    // no Eitaa login: the look-up stores «unknown» and the catalog has no support link
    let body: any = await (await get(t, '/miniapp/api/catalog')).json();
    expect(body.support).toBeNull();
    await Promise.all(waits);
    expect(JSON.parse(one(t.monshiDb, 'SELECT value FROM app_state WHERE key = ?', SUPPORT_STATE_KEY).value)).toMatchObject({ u: null });

    // with a session (stored the way the login does)
    const apps = t.apps();
    const { saveSession } = await import('../../src/monshi/eitaa/session');
    await saveSession(apps.monshi!, { token: 'T', imei: 'i', me: { id: '1', name: 'S' }, sid: 's1', pts: 1, date: 1, qts: 0 });
    e.respond('users.getFullUser', {
      _: 'userFull', flags: 0, user: eUser(1, 'S', 'mai_support'), settings: { _: 'peerSettings', flags: 0 },
      notify_settings: { _: 'peerNotifySettings', flags: 0 }, common_chats_count: 0,
    });
    expect(await refreshSupportUsername(t.apps().monshi!)).toBe('mai_support');
    expect(e.methods()).toEqual(['users.getFullUser']);
    body = await (await get(t, '/miniapp/api/catalog')).json();
    expect(body.support).toBe('mai_support');
    expect(waits.length).toBe(1); // a fresh value is not looked up again
  });
});

describe('GET /miniapp/api/photo/:id', () => {
  it('proxies the Telegram photo with long cache headers; never leaks the token or file path', async () => {
    const fetched: string[] = [];
    const t = env({
      fetch: (async (input: any) => {
        fetched.push(String(input));
        return new Response(JPEG, { headers: { 'Content-Type': 'application/octet-stream' } });
      }) as typeof fetch,
    });
    seedCatalog(t);
    const id = one(t.storeDb, "SELECT id FROM customer_products WHERE photo_file_id = 'PHOTO-1'").id;
    const v = await photoVersion('PHOTO-1');
    const r = await get(t, `/miniapp/api/photo/${id}?v=${v}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('image/jpeg');
    expect(r.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(JPEG);
    expect(t.tg.of('getFile')[0].payload.file_id).toBe('PHOTO-1');
    expect(fetched).toEqual(['https://api.telegram.org/file/botstore-token/documents/PHOTO-1.pdf']);
    // a stale version still works, briefly cached
    expect((await get(t, `/miniapp/api/photo/${id}?v=000000000000`)).headers.get('Cache-Control')).toBe('public, max-age=300');
  });

  it('404 without a photo or for an inactive product; 502 (no details) when Telegram fails', async () => {
    const t = env({ fetch: (async () => new Response('err', { status: 500 })) as typeof fetch });
    seedCatalog(t);
    const noPhoto = one(t.storeDb, "SELECT id FROM customer_products WHERE name = 'GPT — 1'").id;
    expect((await get(t, '/miniapp/api/photo/' + noPhoto)).status).toBe(404);
    expect((await get(t, '/miniapp/api/photo/99999')).status).toBe(404);
    const id = one(t.storeDb, "SELECT id FROM customer_products WHERE photo_file_id = 'PHOTO-1'").id;
    const r = await get(t, '/miniapp/api/photo/' + id);
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain('store-token');
  });
});

describe('GET /miniapp/api/photo/:id — cost control', () => {
  afterEach(() => { delete (globalThis as any).caches; });

  it('a made-up ?v= is served from the cached current version: no second Telegram download', async () => {
    const store = new Map<string, Response>();
    (globalThis as any).caches = {
      default: {
        async match(k: string) { return store.get(k)?.clone(); },
        async put(k: string, r: Response) { store.set(k, r); },
      },
    };
    const fetched: string[] = [];
    const t = env({ fetch: (async (input: any) => { fetched.push(String(input)); return new Response(JPEG); }) as typeof fetch });
    seedCatalog(t);
    const id = one(t.storeDb, "SELECT id FROM customer_products WHERE photo_file_id = 'PHOTO-1'").id;
    // the first request has a bogus version: fetched once, stored under the current version's key
    const r1 = await get(t, `/miniapp/api/photo/${id}?v=bogus${Date.now()}`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('Cache-Control')).toBe('public, max-age=300');
    await Promise.all(waits);
    for (const v of ['000000000000', 'x', '']) {
      const r = await get(t, `/miniapp/api/photo/${id}?v=${v}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('Cache-Control')).toBe('public, max-age=300');
      expect(new Uint8Array(await r.arrayBuffer())).toEqual(JPEG);
    }
    const cur = await get(t, `/miniapp/api/photo/${id}?v=${await photoVersion('PHOTO-1')}`);
    expect(cur.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(fetched).toHaveLength(1);
    expect(t.tg.of('getFile')).toHaveLength(1);
  });

  it('Telegram fetches are limited per IP (cache misses only)', async () => {
    const t = env({ fetch: (async () => new Response(JPEG)) as typeof fetch });
    seedCatalog(t);
    const id = one(t.storeDb, "SELECT id FROM customer_products WHERE photo_file_id = 'PHOTO-1'").id;
    const hit = (ip: string) => get(t, `/miniapp/api/photo/${id}?v=r${Math.random()}`, { 'CF-Connecting-IP': ip });
    for (let i = 0; i < IP_PHOTO_FETCHES_PER_HOUR; i++) expect((await hit('5.5.5.5')).status).toBe(200);
    const r = await hit('5.5.5.5');
    expect(r.status).toBe(429);
    expect(t.tg.of('getFile')).toHaveLength(IP_PHOTO_FETCHES_PER_HOUR);
    expect((await hit('6.6.6.6')).status).toBe(200);
  });
});

describe('POST /miniapp/api/checkout', () => {
  it('503 without the app token, 401 on bad initData', async () => {
    const off = env({ token: false });
    const pid = seedProduct(off);
    const r1 = await checkout(off, pid);
    expect(r1.status).toBe(503);
    expect((await r1.json() as any).error).toMatch(/چت پشتیبانی/);

    const t = env();
    const id = seedProduct(t);
    seedCard(t);
    expect((await checkout(t, id, 'garbage')).status).toBe(401);
    expect((await checkout(t, id, await initData(USER, undefined, 'other-token'))).status).toBe(401);
    expect((await checkout(t, id, await initData(USER, Math.floor(Date.now() / 1000) - 25 * 3600))).status).toBe(401);
    const tampered = (await initData()).replace('279058397', '1');
    expect((await checkout(t, id, tampered)).status).toBe(401);
  });

  it('returns the amount, card and a signed acceptance; reads only', async () => {
    const t = env();
    const id = seedProduct(t, { name: '‏GPT Plus', price: 500000 });
    seedCard(t);
    const before = storeSnapshot(t);
    t.storeDb.log.length = 0;
    const r = await checkout(t, id);
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    const body: any = await r.json();
    expect(body).toMatchObject({ ok: true, product: { id, name: 'GPT Plus', price: 500000 }, card: { number: '6037123412341234', holder: 'Ali Test' } });
    expect(body.acceptToken).toMatch(new RegExp('^' + USER.id + '\\.' + id + '\\.500000\\.\\d+\\.[0-9a-f]{64}$'));
    expect(body.acceptedText).toMatch(/^ساعت /);
    expect(storeWrites(t)).toEqual([]);
    expect(storeSnapshot(t)).toEqual(before);
  });

  it('unavailable 409, inactive/missing 404, no card 503, bad body 400', async () => {
    const t = env();
    const off = seedProduct(t);
    q(t.storeDb, 'UPDATE customer_products SET is_available = 0 WHERE id = ?', off);
    const dead = seedProduct(t, { active: 0 });
    const ok = seedProduct(t);
    expect((await checkout(t, off)).status).toBe(409);
    expect((await checkout(t, dead)).status).toBe(404);
    expect((await checkout(t, 4242)).status).toBe(404);
    expect((await checkout(t, ok)).status).toBe(503); // no card yet
    expect((await checkout(t, 'x' as any)).status).toBe(400);
  });
});

describe('POST /miniapp/api/receipt', () => {
  async function ready(opts: Parameters<typeof env>[0] = {}) {
    const t = env({ notify: '', ...opts });
    const id = seedProduct(t, { name: '‏GPT Plus', price: 500000 });
    seedCard(t);
    const co: any = await (await checkout(t, id)).json();
    t.tg.reset();
    return { t, id, token: co.acceptToken as string };
  }

  it('forwards the photo to the owner like an Eitaa chat receipt and stores it in the customer history', async () => {
    const { t, id, token } = await ready();
    const before = storeSnapshot(t);
    t.storeDb.log.length = 0;
    const r = await receipt(t, { productId: id, acceptToken: token });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true });

    const photos = t.tg.of('sendPhoto', OWNER.id);
    expect(photos).toHaveLength(1);
    const caption: string = photos[0].payload.caption;
    expect(caption).toContain('🧾 رسید پرداخت (برنامک) · GPT Plus · ۵۰۰٬۰۰۰ تومان');
    expect(caption).toMatch(/📜 شرایط را پذیرفته: ساعت /);
    expect(caption).toContain('👤 ایتا: مهدی هاشمی · 279058397');
    expect(caption).toContain('📗 ایتا · مهدی هاشمی');
    expect(photos[0].payload.photo.constructor.name).toBe('InputFile');

    const chatId = -USER.id;
    expect(one(t.monshiDb, 'SELECT first_name FROM customers WHERE chat_id = ?', chatId).first_name).toBe('مهدی هاشمی');
    const msg = one(t.monshiDb, 'SELECT * FROM messages WHERE chat_id = ?', chatId);
    expect(msg).toMatchObject({ direction: 'in', message_type: 'photo', business_connection_id: 'eitaa' });
    expect(msg.telegram_message_id).toBeLessThan(0);
    expect(msg.text).toContain('🧾 رسید از برنامک · GPT Plus');
    // a Reply to the notification reaches this Eitaa customer (reply bridge link)
    expect(one(t.monshiDb, 'SELECT customer_chat_id FROM notify_links').customer_chat_id).toBe(chatId);

    // never creates or changes store orders (or anything else in the store)
    expect(storeWrites(t)).toEqual([]);
    expect(storeSnapshot(t)).toEqual(before);
  });

  it('keeps the username and name the Eitaa poller stored for an existing customer', async () => {
    const { t, id, token } = await ready();
    q(t.monshiDb, "INSERT INTO customers (chat_id, username, first_name, first_seen_at, last_message_at) VALUES (?, 'mahdi_e', 'Mahdi', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')", -USER.id);
    expect((await receipt(t, { productId: id, acceptToken: token })).status).toBe(200);
    const c = one(t.monshiDb, 'SELECT * FROM customers WHERE chat_id = ?', -USER.id);
    expect(c).toMatchObject({ username: 'mahdi_e', first_name: 'Mahdi', first_seen_at: '2026-01-01T00:00:00Z' });
    expect(c.last_message_at).not.toBe('2026-01-01T00:00:00Z');
  });

  it('a changed price is flagged to the owner; the customer is charged what they saw', async () => {
    const { t, id, token } = await ready();
    q(t.storeDb, 'UPDATE customer_products SET price = 650000 WHERE id = ?', id);
    expect((await receipt(t, { productId: id, acceptToken: token })).status).toBe(200);
    const caption: string = t.tg.of('sendPhoto', OWNER.id)[0].payload.caption;
    expect(caption).toContain('· ۵۰۰٬۰۰۰ تومان');
    expect(caption).toContain('⚠️ قیمت فعلی محصول: ۶۵۰٬۰۰۰ تومان');
  });

  it('503 without the token; 401 on bad initData; 400 on a missing/forged/foreign acceptance', async () => {
    const off = env({ token: false });
    expect((await receipt(off, { productId: 1 })).status).toBe(503);

    const { t, id, token } = await ready();
    expect((await receipt(t, { productId: id, acceptToken: token, init: 'nope' })).status).toBe(401);
    expect((await receipt(t, { productId: id })).status).toBe(400);
    expect((await receipt(t, { productId: id, acceptToken: token.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')) })).status).toBe(400);
    // someone else's acceptance, or another product's
    const other = await initData({ id: 5, first_name: 'X' });
    expect((await receipt(t, { productId: id, acceptToken: token, init: other })).status).toBe(400);
    expect((await receipt(t, { productId: id + 1, acceptToken: token })).status).toBe(400);
    // older than a day
    const old = await signAcceptance(APP_TOKEN, USER.id, id, 500000, Date.now() - 25 * 3600 * 1000);
    expect((await receipt(t, { productId: id, acceptToken: old })).status).toBe(400);
    expect(t.tg.of('sendPhoto')).toHaveLength(0);
    expect(q(t.monshiDb, 'SELECT * FROM messages')).toHaveLength(0);
  });

  it('only real JPEG/PNG/WebP images of at most 5 MB (magic bytes, not the MIME type)', async () => {
    const { t, id, token } = await ready();
    const fake = new TextEncoder().encode('<html>not an image</html>');
    const r1 = await receipt(t, { productId: id, acceptToken: token, bytes: fake, type: 'image/jpeg' });
    expect(r1.status).toBe(415);
    expect((await r1.json() as any).error).toMatch(/JPG/);
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(JPEG);
    expect((await receipt(t, { productId: id, acceptToken: token, bytes: big })).status).toBe(413);
    expect(t.tg.of('sendPhoto')).toHaveLength(0);
    expect((await receipt(t, { productId: id, acceptToken: token, bytes: PNG, type: 'application/octet-stream' })).status).toBe(200);
    const webp = new Uint8Array([...new TextEncoder().encode('RIFF'), 1, 0, 0, 0, ...new TextEncoder().encode('WEBPVP8 ')]);
    expect((await receipt(t, { productId: id, acceptToken: token, bytes: webp })).status).toBe(200);
  });

  it('a body larger than 5 MB is refused while streaming, even without Content-Length (chunked upload)', async () => {
    const { t, id, token } = await ready();
    const form = new FormData();
    form.append('productId', String(id));
    form.append('acceptToken', token);
    const big = new Uint8Array(MAX_RECEIPT_BYTES * 3);
    big.set(JPEG);
    form.append('photo', new File([big], 'r.jpg', { type: 'image/jpeg' }));
    const encoded = new Response(form);
    const ct = encoded.headers.get('Content-Type')!;
    const all = new Uint8Array(await encoded.arrayBuffer());
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= all.length) return c.close();
        c.enqueue(all.subarray(pulled, pulled + 256 * 1024));
        pulled += 256 * 1024;
      },
    });
    const req = new Request(BASE + '/miniapp/api/receipt', {
      method: 'POST', body: stream, duplex: 'half',
      headers: { 'Content-Type': ct, 'X-Eitaa-Init-Data': await initData(), 'CF-Connecting-IP': '2.2.2.2' },
    } as RequestInit);
    expect(req.headers.get('Content-Length')).toBeNull();
    const r = await t.worker.fetch(req, t.env, ctx);
    expect(r.status).toBe(413);
    // stopped soon after the cap, not after the whole body
    expect(pulled).toBeLessThan(MAX_RECEIPT_BYTES * 2);
    expect(t.tg.of('sendPhoto')).toHaveLength(0);
    // a normal-size streamed upload still works
    const ok = new Response(await (async () => { const f = new FormData(); f.append('productId', String(id)); f.append('acceptToken', token); f.append('photo', new File([JPEG], 'r.jpg')); return f; })());
    const okReq = new Request(BASE + '/miniapp/api/receipt', {
      method: 'POST', body: ok.body, duplex: 'half',
      headers: { 'Content-Type': ok.headers.get('Content-Type')!, 'X-Eitaa-Init-Data': await initData(), 'CF-Connecting-IP': '2.2.2.2' },
    } as RequestInit);
    expect((await t.worker.fetch(okReq, t.env, ctx)).status).toBe(200);
  });

  it('rate limit: 5 receipts per Eitaa user per hour (counted in MONSHI_DB, so a new IP does not reset it)', async () => {
    const { t, id, token } = await ready();
    for (let i = 0; i < RECEIPTS_PER_HOUR; i++) expect((await receipt(t, { productId: id, acceptToken: token, ip: '9.9.9.' + i })).status).toBe(200);
    const r = await receipt(t, { productId: id, acceptToken: token, ip: '8.8.8.8' });
    expect(r.status).toBe(429);
    expect((await r.json() as any).error).toMatch(/زیاد/);
    expect(t.tg.of('sendPhoto', OWNER.id)).toHaveLength(RECEIPTS_PER_HOUR);
    // another user is not affected
    const u2 = { id: 77, first_name: 'B' };
    const co: any = await (await checkout(t, id, await initData(u2))).json();
    expect((await receipt(t, { productId: id, acceptToken: co.acceptToken, init: await initData(u2), ip: '8.8.8.8' })).status).toBe(200);
  });

  it('rate limit per IP (20 / hour)', async () => {
    const { t, id } = await ready();
    for (let i = 0; i < 20; i++) expect((await receipt(t, { productId: id, acceptToken: 'bad', ip: '3.3.3.3' })).status).toBe(400);
    expect((await receipt(t, { productId: id, acceptToken: 'bad', ip: '3.3.3.3' })).status).toBe(429);
    expect((await receipt(t, { productId: id, acceptToken: 'bad', ip: '4.4.4.4' })).status).toBe(400);
  });

  it('nobody reached → 502 and the history row is removed (the customer can retry)', async () => {
    const { t, id, token } = await ready();
    t.tg.fail('sendPhoto', () => true);
    t.tg.fail('sendMessage', () => true);
    const r = await receipt(t, { productId: id, acceptToken: token });
    expect(r.status).toBe(502);
    expect(q(t.monshiDb, 'SELECT * FROM messages')).toHaveLength(0);
  });

  it('monshi not configured → 503', async () => {
    const t = env({ monshi: false });
    const id = seedProduct(t);
    seedCard(t);
    const co: any = await (await checkout(t, id)).json();
    expect((await receipt(t, { productId: id, acceptToken: co.acceptToken })).status).toBe(503);
  });
});

describe('catalog categories', () => {
  it('brand categories from the names (production data), store groups win, «سایر» last; «خرید N» unchanged', async () => {
    const t = env();
    q(t.storeDb, `INSERT INTO customer_products (id, name, price, sort_order) VALUES
      (9, 'جمینای پرو-3ماهه', 1480000, 0), (8, 'جمینای پرو فمیلی-3ماهه', 750000, 1), (10, 'اسپاتیفای', 100000, 2),
      (1, 'چت جیپیتی پلاس اکانت آماده - یکماهه', 2190000, 3), (4, 'ChatGPT اشتراکی - 4نفره', 750000, 4),
      (7, 'ChatGPT business(دعوت به ورک اسپیس)', 1780000, 5), (3, 'Notion AI - سه ماهه', 1250000, 6)`);
    let body: any = await (await get(t, '/miniapp/api/catalog')).json();
    expect(body.categories).toEqual([
      { id: 'b-gemini', name: 'جمینای', brand: 'gemini', icon: '/miniapp/brand/icons/gemini-color.svg', count: 2 },
      { id: 'b-chatgpt', name: 'ChatGPT', brand: 'chatgpt', icon: '/miniapp/brand/icons/openai.svg', count: 3 },
      { id: 'b-notion', name: 'Notion', brand: 'notion', icon: '/miniapp/brand/icons/notion.svg', count: 1 },
      { id: 'b-other', name: 'سایر', brand: 'other', icon: null, count: 1 },
    ]);
    expect(body.products.map((p: any) => [p.id, p.cat, p.number])).toEqual([
      [9, 'b-gemini', 1], [8, 'b-gemini', 2], [10, 'b-other', 3], [1, 'b-chatgpt', 4], [4, 'b-chatgpt', 5], [7, 'b-chatgpt', 6], [3, 'b-notion', 7],
    ]);

    // the owner groups the two Gemini plans: the group becomes their category (icon from the brand still)
    const t2 = env();
    q(t2.storeDb, "INSERT INTO product_groups (id, name, sort_order) VALUES (5, 'گوگل جمینای', 0)");
    q(t2.storeDb, `INSERT INTO customer_products (id, name, price, sort_order, group_id) VALUES
      (9, 'جمینای پرو-3ماهه', 1480000, 0, 5), (8, 'جمینای فمیلی', 750000, 1, 5), (3, 'Notion AI', 1250000, 2, NULL)`);
    body = await (await get(t2, '/miniapp/api/catalog')).json();
    expect(body.categories.map((c: any) => [c.id, c.name, c.brand, c.count])).toEqual([['g5', 'گوگل جمینای', 'gemini', 2], ['b-notion', 'Notion', 'notion', 1]]);
  });
});
