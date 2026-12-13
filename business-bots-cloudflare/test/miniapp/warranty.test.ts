import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, OWNER, type TestEnv } from '../helpers/env';
import { one, q, seedCard, seedProduct } from '../helpers/seed';
import { signInitData } from '../../src/miniapp/initData';
import { readAcceptance, signAcceptance } from '../../src/miniapp/api';
import { resetRateLimits } from '../../src/miniapp/rateLimit';

const APP_TOKEN = 'eitaa-app-token';
const USER = { id: 279058397, first_name: 'مهدی' };
const BASE = 'https://bots.example.test';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3, 4, 5]);
const ctx: any = { waitUntil() {}, passThroughOnException() {} };
const fa = (n: number) => n.toLocaleString('fa-IR');

beforeEach(() => resetRateLimits());
afterEach(() => resetRateLimits());

async function initData(): Promise<string> {
  const f = { auth_date: String(Math.floor(Date.now() / 1000)), chat_type: 'private', user: JSON.stringify(USER) };
  return new URLSearchParams({ ...f, hash: await signInitData(f, APP_TOKEN) }).toString();
}
function setup() {
  const t = makeTestEnv({ notify: '' });
  t.env.EITAA_APP_TOKEN = APP_TOKEN;
  seedCard(t);
  const pid = seedProduct(t, { name: 'GPT Plus', price: 2190000 });
  const w30 = Number(t.storeDb.sqlite.prepare('INSERT INTO product_warranties (product_id, days, price, is_recommended, sort_order) VALUES (?, 30, 2490000, 1, 30)').run(pid).lastInsertRowid);
  const w15 = Number(t.storeDb.sqlite.prepare('INSERT INTO product_warranties (product_id, days, price, is_recommended, sort_order) VALUES (?, 15, 2390000, 0, 15)').run(pid).lastInsertRowid);
  return { t, pid, w15, w30 };
}
async function checkout(t: TestEnv, body: Record<string, unknown>) {
  return t.worker.fetch(new Request(BASE + '/miniapp/api/checkout', {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Eitaa-Init-Data': await initData(), 'CF-Connecting-IP': '1.1.1.1' },
  }), t.env, ctx);
}
async function receipt(t: TestEnv, productId: number, acceptToken: string) {
  const form = new FormData();
  form.append('productId', String(productId));
  form.append('acceptToken', acceptToken);
  form.append('photo', new File([JPEG], 'r.jpg', { type: 'image/jpeg' }));
  return t.worker.fetch(new Request(BASE + '/miniapp/api/receipt', {
    method: 'POST', body: form, headers: { 'X-Eitaa-Init-Data': await initData(), 'CF-Connecting-IP': '2.2.2.2' },
  }), t.env, ctx);
}

describe('mini app: warranty options', () => {
  it('the catalog lists the options (price = «بدون گارانتی»); a product without options has []', async () => {
    const { t, pid, w15, w30 } = setup();
    const plain = seedProduct(t, { name: 'Plain', price: 1000 });
    const body: any = await (await t.worker.fetch(new Request(BASE + '/miniapp/api/catalog'), t.env, ctx)).json();
    const p = body.products.find((x: any) => x.id === pid);
    expect(p.price).toBe(2190000);
    expect(p.warranties).toEqual([{ id: w15, days: 15, price: 2390000, recommended: false }, { id: w30, days: 30, price: 2490000, recommended: true }]);
    expect(body.products.find((x: any) => x.id === plain).warranties).toEqual([]);
  });

  it('checkout prices from the DB by option id; no option / «0» = the product price', async () => {
    const { t, pid, w30 } = setup();
    const a: any = await (await checkout(t, { productId: pid, warrantyId: w30 })).json();
    expect(a).toMatchObject({ ok: true, product: { id: pid, price: 2490000, warrantyDays: 30 } });
    expect(a.acceptToken).toMatch(new RegExp('^' + USER.id + '\\.' + pid + '\\.2490000\\.\\d+\\.30\\.[0-9a-f]{64}$'));
    const b: any = await (await checkout(t, { productId: pid, warrantyId: null })).json();
    expect(b.product).toEqual({ id: pid, name: 'GPT Plus', price: 2190000 });
    expect(b.acceptToken).toMatch(new RegExp('^' + USER.id + '\\.' + pid + '\\.2190000\\.\\d+\\.[0-9a-f]{64}$'));
    const c: any = await (await checkout(t, { productId: pid })).json();
    expect(c.product.price).toBe(2190000);
  });

  it('a client price is ignored; an option of another product, unknown or malformed ids are 400', async () => {
    const { t, pid } = setup();
    const other = seedProduct(t, { name: 'Other', price: 1000 });
    const foreign = Number(t.storeDb.sqlite.prepare('INSERT INTO product_warranties (product_id, days, price) VALUES (?, 30, 1)').run(other).lastInsertRowid);
    for (const warrantyId of [foreign, 9999, -1, 'abc', 1.5, {}]) {
      const r = await checkout(t, { productId: pid, warrantyId });
      expect(r.status, JSON.stringify(warrantyId)).toBe(400);
    }
    const r = await checkout(t, { productId: pid, price: 1, warrantyPrice: 1 });
    expect(((await r.json()) as any).product.price).toBe(2190000);
  });

  it('the acceptance token binds the warranty; the receipt tells the owner which warranty was bought', async () => {
    const { t, pid, w30 } = setup();
    const co: any = await (await checkout(t, { productId: pid, warrantyId: w30 })).json();
    const read = await readAcceptance(APP_TOKEN, co.acceptToken, USER.id, pid, Date.now());
    expect(read).toMatchObject({ price: 2490000, warrantyDays: 30 });
    // dropping or editing the warranty part invalidates the signature
    const parts = co.acceptToken.split('.');
    const noW = [...parts.slice(0, 4), parts[5]].join('.');
    expect(await readAcceptance(APP_TOKEN, noW, USER.id, pid, Date.now())).toBeNull();
    const w60 = [...parts.slice(0, 4), '60', parts[5]].join('.');
    expect(await readAcceptance(APP_TOKEN, w60, USER.id, pid, Date.now())).toBeNull();
    // an old-format token (no warranty) still reads
    const old = await signAcceptance(APP_TOKEN, USER.id, pid, 500, Date.now());
    expect(await readAcceptance(APP_TOKEN, old, USER.id, pid, Date.now())).toMatchObject({ price: 500, warrantyDays: 0 });

    t.tg.reset();
    const r = await receipt(t, pid, co.acceptToken);
    expect(r.status).toBe(200);
    const caption: string = t.tg.of('sendPhoto', OWNER.id)[0].payload.caption;
    expect(caption).toContain('🧾 رسید پرداخت (برنامک) · GPT Plus · 🛡 گارانتی ۳۰ روزه · ' + fa(2490000) + ' تومان');
    expect(caption).not.toContain('قیمت فعلی');
    // the owner is warned when the option's price changed meanwhile
    q(t.storeDb, 'UPDATE product_warranties SET price = 2990000 WHERE id = ?', w30);
    t.tg.reset();
    await receipt(t, pid, co.acceptToken);
    expect(t.tg.of('sendPhoto', OWNER.id)[0].payload.caption).toContain('⚠️ قیمت فعلی این گارانتی: ' + fa(2990000) + ' تومان');
    // never writes an order
    expect(one(t.storeDb, 'SELECT COUNT(*) n FROM orders').n).toBe(0);
  });
});
