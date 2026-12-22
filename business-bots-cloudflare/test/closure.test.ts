import { beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, makeTestEnv, OWNER, type TestEnv } from './helpers/env';
import { businessMessageUpdate, callbackUpdate, documentUpdate, photoUpdate, textUpdate } from './helpers/updates';
import { one, q, seedCard, seedProduct } from './helpers/seed';
import { CUST, businessReplies, connect, setHours } from './helpers/monshi';
import { decodeCall, difference, fakeEitaa as eitaaFake, eMsg, eUser, peerUser, state } from './helpers/fakeEitaa';
import { CLOSED_ALERT, CLOSED_FROM, CLOSED_TEXT, CLOSED_UNTIL, isClosed } from '../src/lib/closure';
import { handleApi } from '../src/miniapp/api';

const DAY = 86_400_000;
const INSIDE = new Date(CLOSED_FROM.getTime() + DAY);
const BEFORE = new Date(CLOSED_FROM.getTime() - 1000);
const at = (t: TestEnv, d: Date) => { t.deps.now = () => d; };
const U = { id: 2002, first_name: 'Ali', username: 'ali_user' };

beforeEach(() => { (globalThis as any).__closureOn = true; });

describe('closure window', () => {
  it('is half-open: closed from CLOSED_FROM, open again exactly at CLOSED_UNTIL', () => {
    expect(isClosed(BEFORE)).toBe(false);
    expect(isClosed(CLOSED_FROM)).toBe(true);
    expect(isClosed(new Date(CLOSED_UNTIL.getTime() - 1))).toBe(true);
    expect(isClosed(CLOSED_UNTIL)).toBe(false);
    expect(CLOSED_ALERT.length).toBeLessThanOrEqual(200);
  });
});

describe('store bot while closed', () => {
  const setup = (when = INSIDE) => { const t = makeTestEnv({ monshi: false }); at(t, when); seedProduct(t); seedCard(t); return t; };

  it('a customer message gets only the notice', async () => {
    const t = setup();
    await t.send('store', textUpdate(U, 'سلام'));
    expect(t.tg.of('sendMessage')).toHaveLength(1);
    expect(t.tg.texts(U.id)).toEqual([CLOSED_TEXT]);
  });

  it('a button press answers with the short alert and does nothing else', async () => {
    const t = setup();
    await t.send('store', callbackUpdate(U, 'cust_prod_1'));
    const a = t.tg.of('answerCallbackQuery');
    expect(a).toHaveLength(1);
    expect(a[0].payload).toMatchObject({ text: CLOSED_ALERT, show_alert: true });
    expect(t.tg.of('sendMessage')).toHaveLength(0);
    expect(q(t.storeDb, 'SELECT * FROM checkout_drafts')).toHaveLength(0);
  });

  it('/start with ref_ and src_ still records the customer and attribution, then shows the notice', async () => {
    const t = setup();
    await t.send('store', textUpdate({ id: 3001, first_name: 'Ref' }, '/start'));
    await t.send('store', textUpdate(U, '/start src_insta'));
    expect(t.tg.texts(U.id)).toEqual([CLOSED_TEXT]);
    const c = one(t.storeDb, 'SELECT * FROM customers WHERE telegram_id = ?', U.id);
    expect(c).toBeTruthy();
    expect(JSON.stringify(c)).toContain('insta');
  });

  it('a manual-purchase claim link stays unused while closed and works after reopening', async () => {
    const t = setup();
    await t.send('store', textUpdate(ADMIN, '🛒 ثبت خرید مشتری'));
    await t.send('store', callbackUpdate(ADMIN, 'manual_prod_1'));
    await t.send('store', callbackUpdate(ADMIN, 'manual_purchase_confirm'));
    const raw = t.tg.of('sendMessage', ADMIN.id).at(-1)!.payload.text.match(/\?start=mp_([A-Za-z0-9_-]{43})/)![1];
    await t.send('store', textUpdate(U, '/start mp_' + raw));
    expect(t.tg.texts(U.id)).toEqual([CLOSED_TEXT]);
    expect(one(t.storeDb, 'SELECT status FROM manual_purchase_claims').status).toBe('pending');
    expect(q(t.storeDb, 'SELECT * FROM orders')).toHaveLength(0);
    at(t, CLOSED_UNTIL);
    await t.send('store', textUpdate(U, '/start mp_' + raw));
    expect(one(t.storeDb, 'SELECT status FROM manual_purchase_claims').status).toBe('claimed');
    expect(q(t.storeDb, 'SELECT * FROM orders')).toHaveLength(1);
  });

  it('admins are never affected', async () => {
    const t = setup();
    await t.send('store', textUpdate(ADMIN, '/start'));
    expect(t.tg.texts(ADMIN.id).at(-1)).toContain('سلام مدیر');
    await t.send('store', callbackUpdate(ADMIN, 'noop'));
    expect(t.tg.of('answerCallbackQuery').every((c) => c.payload.text !== CLOSED_ALERT)).toBe(true);
  });

  it('a receipt awaited since before the closure is accepted and reaches the admin; any other photo gets the notice', async () => {
    const t = setup(BEFORE);
    await t.send('store', textUpdate(U, '/start'));
    await t.send('store', callbackUpdate(U, 'cust_prod_1'));
    await t.send('store', callbackUpdate(U, 'cust_disc_skip_1'));
    await t.send('store', callbackUpdate(U, 'cust_agree_1'));
    at(t, new Date(CLOSED_FROM.getTime() + 60_000));
    t.tg.reset();
    await t.send('store', photoUpdate({ id: 2999, first_name: 'Other' }, 'x'));
    expect(t.tg.texts(2999)).toEqual([CLOSED_TEXT]);
    await t.send('store', photoUpdate(U, 'receipt1'));
    expect(one(t.storeDb, 'SELECT status, customer_telegram_id AS c FROM orders')).toEqual({ status: 'pending', c: U.id });
    expect(t.tg.of('copyMessage', ADMIN.id).length).toBeGreaterThan(0);
    // the same customer's second, unawaited file is refused with the notice
    t.tg.reset();
    await t.send('store', documentUpdate(U, 'again'));
    expect(t.tg.texts(U.id)).toEqual([CLOSED_TEXT]);
  });

  it('just before CLOSED_FROM and exactly at CLOSED_UNTIL the bot behaves normally', async () => {
    for (const when of [BEFORE, CLOSED_UNTIL]) {
      const t = setup(when);
      await t.send('store', textUpdate(U, '/start'));
      expect(t.tg.texts(U.id)).not.toContain(CLOSED_TEXT);
      expect(t.tg.of('sendMessage').length).toBeGreaterThan(0);
    }
  });
});

describe('mini app while closed', () => {
  const call = (t: TestEnv, path: string) => {
    t.env.EITAA_APP_TOKEN = 'tok';
    return handleApi(new Request('https://x.test/miniapp/api/' + path, { method: 'POST', body: '{}' }), t.env, { waitUntil() {} } as any, t.deps);
  };
  it('checkout and receipt are refused with the notice; once reopened they run again', async () => {
    const t = makeTestEnv({ store: true, monshi: true });
    at(t, INSIDE);
    for (const p of ['checkout', 'receipt']) {
      const r = await call(t, p);
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ ok: false, error: CLOSED_TEXT });
    }
    at(t, CLOSED_UNTIL);
    expect((await call(t, 'checkout')).status).toBe(401); // normal path: initData is missing
  });
});

describe('monshi (Telegram business) while closed', () => {
  const setup = (when: Date) => {
    let gemini = 0;
    const t = makeTestEnv({ store: false, gemini: true, notify: '6001', fetch: (async () => { gemini++; throw new Error('no network'); }) as any });
    at(t, when);
    return { t, gemini: () => gemini };
  };
  it('sends the notice once per chat, notifies the owner, records unanswered, makes no Gemini call', async () => {
    const { t, gemini } = setup(INSIDE);
    await connect(t);
    setHours(t, 'closed');
    await t.send('monshi', businessMessageUpdate(CUST, 'سلام قیمت چنده'));
    await t.send('monshi', businessMessageUpdate(CUST, 'کسی هست؟'));
    expect(businessReplies(t, CUST.id)).toEqual([CLOSED_TEXT]);
    expect(gemini()).toBe(0);
    expect(t.tg.texts(OWNER.id).filter((x) => x.includes('سلام قیمت چنده')).length).toBeGreaterThan(0);
    expect(q(t.monshiDb, 'SELECT * FROM messages WHERE direction = ? ', 'in')).toHaveLength(2);
    expect(q(t.monshiDb, "SELECT * FROM unanswered WHERE status = 'open'")).toHaveLength(2);
    t.tg.reset();
    await t.send('monshi', textUpdate(OWNER, '/unanswered'));
    expect(t.tg.texts(OWNER.id).at(-1)).toContain('سلام قیمت چنده');
  });
  it('an owner-paused chat stays silent', async () => {
    const { t } = setup(INSIDE);
    await connect(t);
    await t.send('monshi', businessMessageUpdate(CUST, 'سلام'));
    q(t.monshiDb, "UPDATE customers SET automation_paused_until = '2999-01-01T00:00:00.000000+00:00'");
    t.tg.reset();
    await t.send('monshi', businessMessageUpdate(CUST, 'سلام دوباره'));
    expect(businessReplies(t, CUST.id)).toEqual([]);
  });
  it('before CLOSED_FROM and at CLOSED_UNTIL: no notice', async () => {
    for (const when of [BEFORE, CLOSED_UNTIL]) {
      const { t } = setup(when);
      await connect(t);
      setHours(t, 'closed');
      await t.send('monshi', businessMessageUpdate(CUST, 'سلام'));
      expect(businessReplies(t, CUST.id)).not.toContain(CLOSED_TEXT);
    }
  });
});

describe('monshi (Eitaa) while closed', () => {
  const ME = 69152770;
  const CUSTOMER = 555;
  async function setup(when: Date) {
    const e = eitaaFake();
    const t = makeTestEnv({ store: true, notify: '6001', fetch: e.fetch });
    e.respond('auth.sendCode', { _: 'auth.sentCode', flags: 0, type: { _: 'auth.sentCodeTypeApp', length: 5 }, phone_code_hash: 'h1' });
    e.respond('auth.signIn', { _: 'auth.authorization', flags: 0, token: 'SECRET-TOKEN', user: eUser(ME, 'پشتیبانی') });
    await t.send('monshi', textUpdate(OWNER, '/eitaa_login 09137780948'));
    e.respond('updates.getState', state(100));
    await t.send('monshi', textUpdate(OWNER, '/eitaa_code 12345'));
    t.tg.reset();
    q(t.monshiDb, "INSERT OR REPLACE INTO settings (key, value) VALUES ('eitaa_auto_enabled', '1')");
    q(t.storeDb, "INSERT INTO customer_products (name, price, is_available, eitaa_keyword) VALUES ('جمینای', 500000, 1, 'جمینای')");
    seedCard(t);
    at(t, when);
    return { t, e };
  }
  let pts = 500;
  const incoming = (e: ReturnType<typeof eitaaFake>, msgs: [number, string][]) =>
    e.respond('updates.getDifference', difference(++pts, msgs.map(([id, text]) => eMsg(id, peerUser(CUSTOMER), text)), [eUser(CUSTOMER, 'علی', 'ali_e')]));
  const ack = (e: ReturnType<typeof eitaaFake>, ...ids: number[]) => e.respond('messages.sendMessage', ...ids.map((id) => ({ _: 'updateShortSentMessage', flags: 2, id, pts: 1, pts_count: 1, date: 1 })));
  const sends = (e: ReturnType<typeof eitaaFake>) => e.calls.filter((c) => c.method === 'messages.sendMessage').map(decodeCall);

  it('answers a «خرید» keyword with the notice only (no payment details), once, and still notifies the owner', async () => {
    const { t, e } = await setup(INSIDE);
    incoming(e, [[1, 'خرید جمینای']]);
    ack(e, 50);
    await t.cron(INSIDE);
    incoming(e, [[2, 'قیمت']]);
    ack(e, 51);
    await t.cron(INSIDE);
    const out = sends(e);
    expect(out).toHaveLength(1);
    expect(out[0].message).toContain(CLOSED_TEXT);
    expect(out[0].message).not.toContain('6037');
    expect(t.tg.texts(OWNER.id).filter((x) => x.includes('📗')).length).toBeGreaterThanOrEqual(1);
  });
  it('a paused chat stays silent', async () => {
    const { t, e } = await setup(INSIDE);
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at, automation_paused_until) VALUES (?, '2026-01-01', '2026-01-01', '2999-01-01T00:00:00.000000+00:00')", -CUSTOMER);
    incoming(e, [[1, 'سلام']]);
    await t.cron(INSIDE);
    expect(sends(e)).toHaveLength(0);
  });
  it('at CLOSED_UNTIL the normal menu is back', async () => {
    const { t, e } = await setup(CLOSED_UNTIL);
    incoming(e, [[1, 'سلام']]);
    ack(e, 50);
    await t.cron(CLOSED_UNTIL);
    expect(sends(e)[0].message).not.toContain(CLOSED_TEXT);
  });
});

describe('cron while closed', () => {
  it('skips the two customer nudges only; stalled alerts still run; both catch up after reopening', async () => {
    const t = makeTestEnv({ monshi: false });
    seedProduct(t); seedCard(t);
    q(t.storeDb, "INSERT INTO store_kv (key, value) VALUES ('cart_reminder_enabled', '1')");
    // 11:07 Tehran on 3 Dey (closed) and the same minute after the reopening
    const inside = new Date(Date.UTC(2026, 11, 24, 7, 37));
    const after = new Date(Date.UTC(2026, 11, 26, 7, 37));
    q(t.storeDb, "INSERT INTO checkout_drafts (customer_telegram_id, product_id, product_name, price, created_at, reminded) VALUES (7001, 1, 'GPT Plus', 500000, '2026-12-24 05:00:00', 0)");
    q(t.storeDb, "INSERT INTO orders (customer_telegram_id, customer_product_id, product_name, price, status, expires_at, receipt_file_id, receipt_type) VALUES (7002, 1, 'GPT Plus', 500000, 'delivered', datetime('now', '+03:30', '-1 day'), 'f', 'photo')");
    at(t, inside);
    await t.cron(inside);
    expect(t.tg.of('sendMessage')).toHaveLength(0);
    expect(q(t.storeDb, "SELECT * FROM app_state WHERE key = 'reminders_done_day'")).toHaveLength(0);
    expect(one(t.storeDb, 'SELECT reminded_expired AS r FROM orders').r).toBe(0);
    expect(one(t.storeDb, 'SELECT reminded AS r FROM checkout_drafts').r).toBe(0);
    // reopened: the daily reminders run again (an expired order is reminded)
    at(t, after);
    await t.cron(after);
    expect(one(t.storeDb, 'SELECT reminded_expired AS r FROM orders').r).toBe(1);
    expect(t.tg.of('sendMessage', 7002)).toHaveLength(1);
  });
});
