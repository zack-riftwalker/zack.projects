import { AUTO_REPLY_FOOTER } from '../../src/monshi/autoLabel';
import { describe, expect, it } from 'vitest';
import { budgets, makeTestEnv, OWNER, type TestEnv } from '../helpers/env';
import { callbackUpdate, textUpdate } from '../helpers/updates';
import { one, q } from '../helpers/seed';
import { decodeCall, difference, fakeEitaa as eitaaFake, eMsg, eUser, peerUser, state } from '../helpers/fakeEitaa';

import { CRON_RESERVE, pollEitaa } from '../../src/monshi/eitaa/poll';
import { MAX_AUTO_REPLIES_PER_HOUR } from '../../src/monshi/eitaa/auto';
import { DEFAULT_GREETING } from '../../src/monshi/eitaa/menu';

const NOTIFY = 6001;
const CUSTOMER = 555;
const ME = 69152770;
const fa = (n: number) => n.toLocaleString('fa-IR');

type E = ReturnType<typeof eitaaFake>;
async function setup(opts: { auto?: boolean; store?: boolean } = {}): Promise<{ t: TestEnv; e: E }> {
  const e = eitaaFake();
  const t = makeTestEnv({ store: opts.store ?? true, notify: String(NOTIFY), fetch: e.fetch });
  e.respond('auth.sendCode', { _: 'auth.sentCode', flags: 0, type: { _: 'auth.sentCodeTypeApp', length: 5 }, phone_code_hash: 'h1' });
  e.respond('auth.signIn', { _: 'auth.authorization', flags: 0, token: 'SECRET-TOKEN', user: eUser(ME, 'پشتیبانی') });
  await t.send('monshi', textUpdate(OWNER, '/eitaa_login 09137780948'));
  e.respond('updates.getState', state(100));
  await t.send('monshi', textUpdate(OWNER, '/eitaa_code 12345'));
  t.tg.reset();
  if (opts.auto !== false) q(t.monshiDb, "INSERT OR REPLACE INTO settings (key, value) VALUES ('eitaa_auto_enabled', '1')");
  if (opts.store !== false) {
    q(t.storeDb, `INSERT INTO customer_products (name, price, is_available, terms_text, terms_entities, eitaa_keyword) VALUES
      ('جمینای', 500000, 1, 'شرط ۱' || char(10) || 'شرط ۲', '[{"type":"bold","offset":0,"length":5}]', 'جمینای'),
      ('GPT Plus', 800000, 1, NULL, NULL, 'چت'),
      ('کلود', 900000, 0, NULL, NULL, 'کلود')`);
    q(t.storeDb, 'UPDATE customer_products SET compare_at_price = 1000000 WHERE id = 2');
  }
  return { t, e };
}

let pts = 100;
/** One difference served for `polls` polls: a backlog is worked through a few messages per minute (lastId marks what is done). */
const incoming = (e: E, msgs: [number, string][], polls = 1, from = CUSTOMER) => {
  const d = difference(++pts, msgs.map(([id, text]) => eMsg(id, peerUser(from), text)), [eUser(from, 'علی', 'ali_e')]);
  e.respond('updates.getDifference', ...Array.from({ length: polls }, () => d));
};
const run = async (t: TestEnv, n: number) => { for (let i = 0; i < n; i++) await t.cron(); };
const sends = (e: E) => e.calls.filter((c) => c.method === 'messages.sendMessage').map(decodeCall);
const ack = (e: E, ...ids: number[]) => e.respond('messages.sendMessage', ...ids.map((id) => ({ _: 'updateShortSentMessage', flags: 2, id, pts: 1, pts_count: 1, date: 1 })));
/** one poll on a fresh budget; what is left the moment it returns is what the rest of the cron tick can use */
const pollLeft = async (t: TestEnv): Promise<number> => { const m = t.apps().monshi!; await pollEitaa(m); return m.apps.budget.remaining(); };
const notifs = (t: TestEnv) => t.tg.texts(OWNER.id).filter((x) => x.includes('📗'));
const ownerPaused = (t: TestEnv) => one(t.monshiDb, 'SELECT automation_paused_until AS p FROM customers WHERE chat_id = ?', -CUSTOMER)?.p;

// a known customer who already got the automatic menu within the last 24 h
const menuSentRecently = (t: TestEnv, at = '2999-01-01T00:00:00.000Z') =>
  q(t.monshiDb, "INSERT INTO reply_log (chat_id, reply_key, sent_at) VALUES (?, 'eitaa_menu_auto', ?)", -CUSTOMER, at);

describe('Eitaa auto-reply: switches', () => {
  it('feature off → nothing sent, normal notification', async () => {
    const { t, e } = await setup({ auto: false });
    incoming(e, [[1, 'جمینای']]);
    await t.cron();
    expect(sends(e)).toHaveLength(0);
    expect(notifs(t)[0]).toContain('پیام جدید');
  });
  it('global automation off → silent', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "UPDATE settings SET value = '0' WHERE key = 'automation_enabled'");
    incoming(e, [[1, 'جمینای']]);
    await t.cron();
    expect(sends(e)).toHaveLength(0);
    expect(notifs(t)[0]).toContain('پیام جدید');
  });
  it('store not configured → feature off, no throw', async () => {
    const { t, e } = await setup({ store: false });
    incoming(e, [[1, 'جمینای']]);
    await t.cron();
    expect(sends(e)).toHaveLength(0);
    expect(notifs(t)).toHaveLength(1);
  });
  it('a paused chat → no menu and no reply to a non-keyword; a keyword is still answered', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'سلام']]);
    ack(e, 50);
    await t.cron();
    q(t.monshiDb, "UPDATE customers SET automation_paused_until = '2999-01-01T00:00:00.000000+00:00' WHERE chat_id = ?", -CUSTOMER);
    q(t.monshiDb, "DELETE FROM reply_log WHERE reply_key = 'eitaa_menu_auto'"); // the 24 h menu would be due again
    incoming(e, [[2, 'سلام دوباره']]);
    await t.cron();
    expect(sends(e)).toHaveLength(1); // only the first message's menu
    incoming(e, [[3, 'قیمت']]);
    ack(e, 51);
    await t.cron();
    const out = sends(e);
    expect(out).toHaveLength(2); // the price list, still no 24 h menu
    expect(out[1].message).not.toContain(DEFAULT_GREETING);
    expect(q(t.monshiDb, "SELECT 1 FROM reply_log WHERE reply_key = 'eitaa_menu_auto'")).toHaveLength(0);
  });
  it('a paused chat with global automation off or the switch off → silent even for a keyword', async () => {
    for (const off of ["UPDATE settings SET value = '0' WHERE key = 'automation_enabled'", "UPDATE settings SET value = '0' WHERE key = 'eitaa_auto_enabled'"]) {
      const { t, e } = await setup();
      q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at, automation_paused_until) VALUES (?, '2026-01-01', '2026-01-01', '2999-01-01T00:00:00.000000+00:00')", -CUSTOMER);
      q(t.monshiDb, off);
      incoming(e, [[1, '2']]);
      await t.cron();
      expect(sends(e)).toHaveLength(0);
    }
  });
  it('a paused chat: a sensitive message gets nothing', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at, automation_paused_until) VALUES (?, '2026-01-01', '2026-01-01', '2999-01-01T00:00:00.000000+00:00')", -CUSTOMER);
    incoming(e, [[1, 'رسید']]);
    await t.cron();
    expect(sends(e)).toHaveLength(0);
  });
});

describe('Eitaa auto-reply: matching', () => {
  it('a new customer gets the menu, sent with code entities, saved as out, notified as an auto-reply', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'سلام']]);
    ack(e, 50);
    await t.cron();
    const [s] = sends(e);
    expect(s.flags & 8).toBe(8);
    expect(s.peer).toMatchObject({ _: 'inputPeerUser', access_hash: '777' + CUSTOMER });
    expect(s.message).toContain('🛍 محصولات امروز');
    expect(s.message).toContain('2️⃣ GPT Plus\n      💰 ' + fa(800000) + ' تومان 🔥');
    expect(s.message).not.toContain('کلود');
    const codes = s.entities.filter((x: any) => x._ === 'messageEntityCode');
    expect(codes.map((x: any) => s.message.slice(x.offset, x.offset + x.length))).toEqual(['1', 'منو', 'قیمت']);
    expect(s.entities.filter((x: any) => x._ === 'messageEntityBold')).toHaveLength(2);
    expect(one(t.monshiDb, "SELECT telegram_message_id AS id, business_connection_id AS b, text FROM messages WHERE direction = 'out'")).toMatchObject({ id: 50, b: 'eitaa' });
    expect(notifs(t)[0]).toContain('🤖 جواب خودکار رفت: منو');
  });

  it('a keyword as the first message → menu + product reply', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'جمینای']]);
    ack(e, 50, 51);
    await t.cron();
    const out = sends(e);
    expect(out).toHaveLength(2);
    expect(out[0].message).toContain('🛍 محصولات امروز');
    expect(out[1].message).toContain('📦 جمینای');
    expect(notifs(t)[0]).toContain('🤖 جواب خودکار رفت: منو، جمینای');
  });

  it('«شرایط جمینای» → the product reply with the terms entities converted', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, 'شرایط جمینای']]);
    ack(e, 50);
    await t.cron();
    const [s] = sends(e);
    expect(s.message).toContain('✅ موجود');
    expect(s.message).toContain('شرط ۱\nشرط ۲');
    const bold = s.entities.find((x: any) => x._ === 'messageEntityBold');
    expect(s.message.slice(bold.offset, bold.offset + bold.length)).toBe('شرط ۱');
    expect(s.message).toContain('🛒 برای خرید بنویسید:  خرید 1');
    expect(notifs(t)[0]).toContain('🤖 جواب خودکار رفت: جمینای');
  });

  it('«خرید جمینای» → confirmation + a purchase notification; unavailable → the other text', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, 'خرید جمینای'], [2, 'خرید کلود']], 3);
    ack(e, 50, 51);
    await run(t, 3);
    const out = sends(e);
    expect(out[0].message).toBe('✅ درخواست خرید «جمینای» ثبت شد؛ به‌زودی پیام می‌دهم.' + AUTO_REPLY_FOOTER);
    expect(out[1].message).toBe('⛔️ «کلود» فعلاً ناموجود است؛ به‌زودی پیام می‌دهم.' + AUTO_REPLY_FOOTER);
    expect(notifs(t)[0]).toContain('🛒 خرید از ایتا: جمینای');
    expect(notifs(t)[1]).toContain('🛒 خرید از ایتا: کلود');
  });

  it('«خرید» with a store card set → amount, copyable card number and «send the receipt here»', async () => {
    const { t, e } = await setup();
    q(t.storeDb, "INSERT INTO store_settings (id, card_number, card_holder_name) VALUES (1, '6037991234567890', 'زکریا')");
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, 'خرید چت']]);
    ack(e, 50);
    await t.cron();
    const [s] = sends(e);
    expect(s.message).toContain('✅ درخواست خرید «GPT Plus» ثبت شد.');
    expect(s.message).toContain('💰 مبلغ قابل پرداخت: ' + fa(800000) + ' تومان');
    expect(s.message).toContain('👤 به نام: زکریا');
    expect(s.message).toContain('رسید را همین‌جا بفرستید');
    const code = s.entities.find((x: any) => x._ === 'messageEntityCode');
    expect(s.message.slice(code.offset, code.offset + code.length)).toBe('6037991234567890');
    expect(notifs(t)[0]).toContain('🛒 خرید از ایتا: GPT Plus');
  });

  it('a bare number → that product; «خرید <number>» → the payment message', async () => {
    const { t, e } = await setup();
    q(t.storeDb, "INSERT INTO store_settings (id, card_number, card_holder_name) VALUES (1, '6037991234567890', 'زکریا')");
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, '۲'], [2, 'خرید 2']], 3);
    ack(e, 50, 51);
    await run(t, 3);
    const [p, b] = sends(e);
    expect(p.message).toContain('📦 GPT Plus');
    expect(p.message.endsWith('خرید 2' + AUTO_REPLY_FOOTER)).toBe(true);
    expect(b.message).toContain('✅ درخواست خرید «GPT Plus» ثبت شد.');
  });

  describe('a photo after «خرید» is the payment receipt', () => {
    const photoMsg = (id: number) => ({
      ...eMsg(id, peerUser(CUSTOMER), ''), flags: 512,
      media: { _: 'messageMediaPhoto', flags: 1, photo: {
        _: 'photo', flags: 0, id: '91', access_hash: '92', file_reference: [7, 7], date: 1, dc_id: 2,
        sizes: [{ _: 'photoSize', type: 'm', w: 320, h: 240, size: 9000 }, { _: 'photoSize', type: 'y', w: 1280, h: 960, size: 90000 }, { _: 'photoSize', type: 'w', w: 2560, h: 1920, size: 2_000_000 }],
      } },
    });
    const buyThenPhoto = async (opts: { buy?: boolean } = {}) => {
      const { t, e } = await setup();
      q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
      if (opts.buy !== false) {
        incoming(e, [[1, 'خرید چت']]);
        ack(e, 50);
        await t.cron();
        t.tg.reset();
      }
      const d = difference(++pts, [photoMsg(2)], [eUser(CUSTOMER, 'علی', 'ali_e')]);
      e.respond('updates.getDifference', d);
      return { t, e };
    };
    const getFiles = (e: E) => e.calls.filter((c) => c.method === 'upload.getFile').map(decodeCall);

    it('the photo reaches the owner with the product and amount (largest size under 1 MB)', async () => {
      const { t, e } = await buyThenPhoto();
      e.respond('upload.getFile', { _: 'upload.file', type: { _: 'storage.fileJpeg' }, mtime: 1, bytes: [255, 216, 255, 1, 2, 3] });
      await t.cron();
      const [gf] = getFiles(e);
      expect(gf.location.thumb_size).toBe('y');
      const photos = t.tg.of('sendPhoto', OWNER.id);
      expect(photos).toHaveLength(1);
      expect(photos[0].payload.caption).toContain('🧾 رسید پرداخت · GPT Plus · ' + fa(800000) + ' تومان');
      expect(photos[0].payload.caption).toContain('Reply');
    });

    it('download fails → the receipt notification still comes, as text', async () => {
      const { t, e } = await buyThenPhoto(); // no getFile answer queued = network error
      await t.cron();
      expect(t.tg.of('sendPhoto', OWNER.id)).toHaveLength(0);
      expect(notifs(t).at(-1)).toContain('🧾 رسید پرداخت · GPT Plus');
    });

    it('Telegram refuses the photo → the text notification goes instead', async () => {
      const { t, e } = await buyThenPhoto();
      e.respond('upload.getFile', { _: 'upload.file', type: { _: 'storage.fileJpeg' }, mtime: 1, bytes: [1, 2, 3] });
      t.tg.fail('sendPhoto', () => true, 400, 'Bad Request: IMAGE_PROCESS_FAILED');
      await t.cron();
      expect(notifs(t).at(-1)).toContain('🧾 رسید پرداخت · GPT Plus');
    });

    it('a photo with no recent «خرید» is a normal message, nothing downloaded', async () => {
      const { t, e } = await buyThenPhoto({ buy: false });
      await t.cron();
      expect(getFiles(e)).toHaveLength(0);
      expect(notifs(t).at(-1)).toContain('پیام جدید');
    });
  });

  it('prices and menu on request', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, 'قیمت'], [2, 'منو']], 3);
    ack(e, 50, 51);
    await run(t, 3);
    const out = sends(e);
    expect(out[0].message.startsWith('🛍 محصولات امروز')).toBe(true);
    expect(out[1].message).toContain('👈 فقط «شماره»ی محصول را بفرستید');
  });

  it('sensitive messages and long questions get no auto-reply', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'رسید'], [2, 'جمینای من کار نمیکنه']], 3);
    await run(t, 3);
    expect(sends(e)).toHaveLength(0);
    expect(notifs(t)).toHaveLength(2);
    expect(notifs(t).every((x) => x.includes('پیام جدید'))).toBe(true);
  });

  it('an unrelated short message from a known customer → nothing', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, 'ممنون']]);
    await t.cron();
    expect(sends(e)).toHaveLength(0);
    expect(notifs(t)[0]).toContain('پیام جدید');
  });

  it('a known customer whose last menu was over 24 h ago gets it again, once', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER);
    menuSentRecently(t, '2000-01-01T00:00:00.000Z');
    incoming(e, [[1, 'سلام گل']]);
    ack(e, 50);
    await t.cron();
    expect(sends(e)).toHaveLength(1);
    expect(sends(e)[0].message).toContain('🛍 محصولات امروز');
    expect(notifs(t)[0]).toContain('🤖 جواب خودکار رفت: منو');
    // asking for «منو» right after doesn't resend it inside the same hour, and a plain message stays quiet
    incoming(e, [[2, 'ممنون']]);
    await t.cron();
    expect(sends(e)).toHaveLength(1);
  });
});

describe('Eitaa auto-reply: limits', () => {
  it('the same keyword twice within an hour → one reply', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, 'جمینای'], [2, 'جمینای']], 3);
    ack(e, 50, 51);
    await run(t, 3);
    expect(sends(e)).toHaveLength(1);
    expect(notifs(t)).toHaveLength(2);
  });

  it('the same keyword asked again a few minutes later is answered again', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, 'منو']]);
    ack(e, 50);
    await t.cron();
    q(t.monshiDb, "UPDATE reply_log SET sent_at = ? WHERE reply_key = 'eitaa_menu'", new Date(Date.now() - 4 * 60_000).toISOString());
    incoming(e, [[2, 'منو']]);
    ack(e, 51);
    await t.cron();
    expect(sends(e)).toHaveLength(2);
  });

  it('asking more than the hourly cap → the cap is the number of replies', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    for (let i = 1; i <= MAX_AUTO_REPLIES_PER_HOUR + 1; i++) {
      incoming(e, [[i, 'جمینای']]);
      ack(e, 60 + i);
      await t.cron();
      // past the 3-minute repeat window, so only the hourly cap can stop it
      q(t.monshiDb, "UPDATE reply_log SET sent_at = ? WHERE reply_key = 'eitaa_p_1'", new Date(Date.now() - 10 * 60_000).toISOString());
    }
    expect(sends(e)).toHaveLength(MAX_AUTO_REPLIES_PER_HOUR);
    expect(notifs(t)).toHaveLength(MAX_AUTO_REPLIES_PER_HOUR + 1);
  });
});

describe('Eitaa auto-reply: the owner steps in', () => {
  it('the owner typing in Eitaa pauses the chat; the next keyword («2») is still answered, a non-keyword is not', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, 'سلام']]);
    await t.cron();
    e.respond('updates.getDifference', difference(++pts, [eMsg(2, peerUser(CUSTOMER), 'سلام، در خدمتم', true)]));
    await t.cron();
    expect(ownerPaused(t)).toBeTruthy();
    incoming(e, [[3, 'باشه ممنون از شما']]);
    await t.cron();
    expect(sends(e)).toHaveLength(0);
    for (const [id, two] of [[4, '2'], [5, '۲'], [6, '2️⃣']] as const) {
      q(t.monshiDb, "DELETE FROM reply_log WHERE reply_key = 'eitaa_p_2'"); // past the repeat window
      incoming(e, [[id, two]]);
      ack(e, 50 + id);
      await t.cron();
    }
    const out = sends(e);
    expect(out).toHaveLength(3);
    for (const s of out) expect(s.message).toContain('📦 GPT Plus');
    expect(notifs(t).at(-1)).toContain('🤖 جواب خودکار رفت: GPT Plus');
    expect(ownerPaused(t)).toBeTruthy(); // the pause itself stays
  });

  it('during the pause the per-item cooldown and the hourly cap still hold', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at, automation_paused_until) VALUES (?, '2026-01-01', '2026-01-01', '2999-01-01T00:00:00.000000+00:00')", -CUSTOMER);
    incoming(e, [[1, 'جمینای'], [2, 'جمینای']], 3);
    ack(e, 50);
    await run(t, 3);
    expect(sends(e)).toHaveLength(1); // cooldown
    for (let i = 3; i <= MAX_AUTO_REPLIES_PER_HOUR + 3; i++) {
      q(t.monshiDb, "UPDATE reply_log SET sent_at = ? WHERE reply_key = 'eitaa_p_1'", new Date(Date.now() - 10 * 60_000).toISOString());
      incoming(e, [[i, 'جمینای']]);
      ack(e, 60 + i);
      await t.cron();
    }
    expect(sends(e)).toHaveLength(MAX_AUTO_REPLIES_PER_HOUR);
  });

  it('our own echo with the known id does not pause', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'سلام']]);
    ack(e, 50);
    await t.cron();
    const text = sends(e)[0].message;
    e.respond('updates.getDifference', difference(++pts, [eMsg(50, peerUser(CUSTOMER), text, true)]));
    await t.cron();
    expect(ownerPaused(t)).toBeNull();
    expect(q(t.monshiDb, "SELECT id FROM messages WHERE direction = 'owner'")).toHaveLength(0);
  });

  it('the reply is stored before it is sent: a poll killed mid-reply (a deploy) cannot make its echo look like the owner', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'سلام']]);
    let storedAtSend: any[] = [];
    e.respond('messages.sendMessage', () => {
      storedAtSend = q(t.monshiDb, "SELECT telegram_message_id AS mid, text FROM messages WHERE direction = 'out'");
      return { _: 'updateShortSentMessage', flags: 2, id: 50, pts: 1, pts_count: 1, date: 1 };
    });
    await t.cron();
    expect(storedAtSend).toHaveLength(1);
    expect(storedAtSend[0].mid).toBeLessThan(0); // placeholder until Eitaa answers
    expect(storedAtSend[0].text).toBe(sends(e)[0].message);
    expect(q(t.monshiDb, "SELECT telegram_message_id AS mid FROM messages WHERE direction = 'out'")).toEqual([{ mid: 50 }]);
  });

  it('Eitaa timing out on a send → one retry with the same random_id; the reply goes out', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, '1']]);
    e.respond('messages.sendMessage', () => { throw new DOMException('The operation timed out.', 'TimeoutError'); });
    ack(e, 50);
    await t.cron();
    const out = sends(e);
    expect(out).toHaveLength(2);
    expect(out[1].random_id).toBe(out[0].random_id);
    expect(out[1].message).toContain('📦 جمینای');
    expect(q(t.monshiDb, "SELECT telegram_message_id AS mid FROM messages WHERE direction = 'out'")).toEqual([{ mid: 50 }]);
  });

  it('a non-network Eitaa error is not retried', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, '1']]);
    e.respond('messages.sendMessage', { _: 'rpc_error', error_code: 400, error_message: 'MESSAGE_TOO_LONG' });
    await t.cron();
    expect(sends(e)).toHaveLength(1);
  });

  it('the cron fallback with topics on and two staff accounts still gets the first message through (no silent stall)', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT OR REPLACE INTO settings (key, value) VALUES ('topics_enabled', '1')");
    incoming(e, [[1, 'سلام']]);
    ack(e, 50);
    await t.cron();
    expect(sends(e)).toHaveLength(1); // the menu
    expect(t.tg.calls.filter((c) => c.method === 'sendMessage' && String(c.payload.text).includes('📗'))).not.toHaveLength(0);
  });

  it('a failed send leaves no stored reply', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'سلام']]); // no sendMessage answer queued = network error
    await t.cron();
    expect(q(t.monshiDb, "SELECT id FROM messages WHERE direction = 'out'")).toHaveLength(0);
  });

  it('our own echo when the sent id was unknown (fallback id) does not pause either', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'سلام']]);
    e.respond('messages.sendMessage', { _: 'updates', updates: [], users: [], chats: [], date: 1, seq: 0 }); // no id in the reply
    await t.cron();
    const text = sends(e)[0].message;
    e.respond('updates.getDifference', difference(++pts, [eMsg(77, peerUser(CUSTOMER), text, true)]));
    await t.cron();
    expect(ownerPaused(t)).toBeNull();
    expect(q(t.monshiDb, "SELECT id FROM messages WHERE direction = 'owner'")).toHaveLength(0);
  });
});

describe('Eitaa auto-reply: budget and failures', () => {
  it('a tick with 4 keyword messages stays within 50 and leaves the cron reserve; the rest is done on later polls', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'جمینای'], [2, 'چت'], [3, 'قیمت'], [4, 'خرید چت']], 6);
    ack(e, 50, 51, 52, 53, 54, 55);
    const n = budgets.length;
    expect(await pollLeft(t)).toBeGreaterThanOrEqual(CRON_RESERVE);
    const used = Math.max(...budgets.slice(n).map((b) => b.used));
    expect(used).toBeLessThanOrEqual(50 - 15 + 12); // the poll stops while 15 units stay free (+ the cursor write and a few sends in flight)
    expect(notifs(t).length).toBeGreaterThanOrEqual(1);
    expect(notifs(t).length).toBeLessThan(4); // not everything fits in one minute
    await run(t, 5);
    expect(notifs(t)).toHaveLength(4); // each exactly once
  });

  it('a NEW customer whose first message is a keyword (menu + product) in a multi-message tick keeps the reserve', async () => {
    const { t, e } = await setup();
    const OTHER = 777;
    const d = difference(++pts, [eMsg(1, peerUser(OTHER), 'جمینای'), eMsg(2, peerUser(CUSTOMER), 'چت'), eMsg(3, peerUser(OTHER), 'قیمت')],
      [eUser(OTHER, 'رضا', 'reza_e'), eUser(CUSTOMER, 'علی', 'ali_e')]);
    e.respond('updates.getDifference', d, d, d, d);
    ack(e, 50, 51, 52, 53, 54, 55, 56);
    expect(await pollLeft(t)).toBeGreaterThanOrEqual(CRON_RESERVE);
    expect(sends(e)[0].message).toContain('🛍 محصولات امروز'); // the new customer's menu …
    expect(sends(e)[1].message).toContain('📦 جمینای'); // … then the product reply
    await run(t, 4);
    expect(notifs(t)).toHaveLength(3);
  });

  it('a store failure does not stop forwarding: the message reaches the owner, no auto-reply', async () => {
    const { t, e } = await setup();
    q(t.storeDb, 'DROP TABLE customer_products');
    incoming(e, [[1, 'جمینای']]);
    await t.cron();
    expect(sends(e)).toHaveLength(0);
    expect(notifs(t)).toHaveLength(1);
    expect(notifs(t)[0]).toContain('پیام جدید');
  });

  it('the echo of a bridge reply (unknown sent id) does not pause the chat when reply_bridge_pause is off', async () => {
    const { t, e } = await setup({ auto: false });
    q(t.monshiDb, "INSERT OR REPLACE INTO settings (key, value) VALUES ('reply_bridge_pause', '0')");
    incoming(e, [[1, 'سلام']]);
    await t.cron();
    const notif = one(t.monshiDb, 'SELECT message_id FROM notify_links WHERE recipient_chat_id = ?', OWNER.id).message_id;
    e.respond('messages.sendMessage', { _: 'updates', updates: [], users: [], chats: [], date: 1, seq: 0 }); // no id → fallback id
    const upd = textUpdate(OWNER, 'جواب من');
    upd.message.reply_to_message = { message_id: notif, date: 0, chat: { id: OWNER.id, type: 'private' } };
    await t.send('monshi', upd);
    expect(sends(e)).toHaveLength(1);
    e.respond('updates.getDifference', difference(++pts, [eMsg(88, peerUser(CUSTOMER), 'جواب من', true)]));
    await t.cron();
    expect(ownerPaused(t)).toBeNull();
    expect(q(t.monshiDb, "SELECT id FROM messages WHERE direction = 'owner'")).toHaveLength(1);
  });

  it('a failed send still notifies, and releases the claim so a retry can send', async () => {
    const { t, e } = await setup();
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER); menuSentRecently(t);
    incoming(e, [[1, 'جمینای']]);
    e.respond('messages.sendMessage', { _: 'rpc_error', error_code: 500, error_message: 'INTERNAL' });
    await t.cron();
    expect(notifs(t)).toHaveLength(1);
    expect(notifs(t)[0]).toContain('پیام جدید');
    expect(q(t.monshiDb, "SELECT 1 FROM reply_log WHERE reply_key LIKE 'eitaa_%' AND reply_key != 'eitaa_menu_auto'")).toHaveLength(0);
    expect(q(t.monshiDb, "SELECT 1 FROM messages WHERE direction = 'out'")).toHaveLength(0);
  });
});

describe('Eitaa: the owner types a keyword in a customer chat', () => {
  const ownerSays = (e: E, id: number, text: string, times = 1) => {
    const d = difference(++pts, [eMsg(id, peerUser(CUSTOMER), text, true)], [eUser(CUSTOMER, 'علی', 'ali_e')]);
    e.respond('updates.getDifference', ...Array.from({ length: times }, () => d));
  };
  const known = (t: TestEnv) => {
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER);
  };

  it('«2» → product 2 goes to that chat once, stored as out with the real id; no pause; owner message kept', async () => {
    const { t, e } = await setup();
    known(t);
    ownerSays(e, 40, '2');
    ack(e, 41);
    await t.cron();
    const out = sends(e);
    expect(out).toHaveLength(1);
    expect(out[0].peer).toMatchObject({ _: 'inputPeerUser', user_id: String(CUSTOMER) });
    expect(out[0].message).toContain('📦 GPT Plus');
    expect(q(t.monshiDb, "SELECT telegram_message_id AS mid FROM messages WHERE direction = 'out'")).toEqual([{ mid: 41 }]);
    expect(q(t.monshiDb, "SELECT text FROM messages WHERE direction = 'owner'")).toEqual([{ text: '2' }]);
    expect(e.methods()).not.toContain('messages.deleteMessages');
    expect(ownerPaused(t)).toBeNull();
    expect(notifs(t)).toHaveLength(0);
  });

  it('«منو», «قیمت» and «خرید 2» (with the card) → menu, price list, payment; the receipt after it is recognised', async () => {
    const { t, e } = await setup();
    known(t);
    q(t.storeDb, "INSERT OR REPLACE INTO store_settings (id, card_number, card_holder_name) VALUES (1, '6037000000000000', 'تست')");
    ownerSays(e, 40, 'منو'); ack(e, 41); await t.cron();
    ownerSays(e, 42, 'قیمت'); ack(e, 43); await t.cron();
    ownerSays(e, 44, 'خرید 2'); ack(e, 45); await t.cron();
    const out = sends(e).map((s) => s.message);
    expect(out).toHaveLength(3);
    expect(out[0]).toContain(DEFAULT_GREETING);
    expect(out[1]).toContain('🛍 محصولات امروز');
    expect(out[1]).not.toContain(DEFAULT_GREETING);
    expect(out[2]).toContain('6037000000000000');
    expect(q(t.monshiDb, "SELECT 1 FROM reply_log WHERE reply_key = 'eitaa_buy_2'")).toHaveLength(1);
  });

  it('no cooldown and no hourly cap for owner commands', async () => {
    const { t, e } = await setup();
    known(t);
    // distinct texts: the same owner text twice within 10 minutes is taken for an echo (existing echo check)
    const words = ['1', '۱', '1️⃣', '2', '۲', '2️⃣', 'منو', 'قیمت', 'شرایط 1', 'شرایط 2', 'قیمت 1', 'قیمت 2'];
    expect(words.length).toBe(MAX_AUTO_REPLIES_PER_HOUR + 2);
    for (const [i, w] of words.entries()) {
      ownerSays(e, 100 + 2 * i, w);
      ack(e, 101 + 2 * i);
      await t.cron();
    }
    expect(sends(e)).toHaveLength(MAX_AUTO_REPLIES_PER_HOUR + 2);
  });

  it('the same owner message seen twice → answered once', async () => {
    const { t, e } = await setup();
    known(t);
    ownerSays(e, 40, '2', 2);
    ack(e, 41, 42);
    await t.cron();
    // a second poll that sees it again (the cursor did not move: e.g. the fast poller and the cron overlapped)
    q(t.monshiDb, "UPDATE app_state SET value = json_set(value, '$.lastId', 0, '$.pts', 100) WHERE key = 'eitaa_session'");
    await t.cron();
    expect(e.methods().filter((m) => m === 'updates.getDifference')).toHaveLength(2);
    expect(sends(e)).toHaveLength(1);
  });

  it('the echo of the bot reply to an owner keyword triggers nothing and does not pause (no loop)', async () => {
    const { t, e } = await setup();
    known(t);
    ownerSays(e, 40, 'منو');
    ack(e, 41);
    await t.cron();
    const text = sends(e)[0].message;
    // known id, then the same text under an id we never learned
    e.respond('updates.getDifference', difference(++pts, [eMsg(41, peerUser(CUSTOMER), text, true), eMsg(99, peerUser(CUSTOMER), text, true)]));
    await t.cron();
    expect(sends(e)).toHaveLength(1);
    expect(ownerPaused(t)).toBeNull();
    expect(q(t.monshiDb, "SELECT text FROM messages WHERE direction = 'owner'")).toEqual([{ text: 'منو' }]);
  });

  it('a normal owner message still pauses and sends nothing; feature off → a keyword is just an owner message', async () => {
    const { t, e } = await setup();
    known(t);
    ownerSays(e, 40, 'سلام، در خدمتم');
    await t.cron();
    expect(sends(e)).toHaveLength(0);
    expect(ownerPaused(t)).toBeTruthy();

    const off = await setup({ auto: false });
    known(off.t);
    ownerSays(off.e, 40, '2');
    await off.t.cron();
    expect(sends(off.e)).toHaveLength(0);
    expect(one(off.t.monshiDb, 'SELECT automation_paused_until AS p FROM customers WHERE chat_id = ?', -CUSTOMER)?.p).toBeTruthy();
  });

  it('a backlog of owner keywords plus customer messages keeps the cron reserve', async () => {
    const { t, e } = await setup();
    known(t);
    const msgs = [eMsg(1, peerUser(CUSTOMER), '1', true), eMsg(2, peerUser(CUSTOMER), 'قیمت'), eMsg(3, peerUser(CUSTOMER), 'خرید 2', true),
      eMsg(4, peerUser(CUSTOMER), 'منو', true), eMsg(5, peerUser(CUSTOMER), 'جمینای'), eMsg(6, peerUser(CUSTOMER), '2', true)];
    const d = difference(++pts, msgs, [eUser(CUSTOMER, 'علی', 'ali_e')]);
    e.respond('updates.getDifference', d, d, d, d, d, d);
    ack(e, ...Array.from({ length: 12 }, (_, i) => 50 + i));
    const n = budgets.length;
    expect(await pollLeft(t)).toBeGreaterThanOrEqual(CRON_RESERVE);
    expect(Math.max(...budgets.slice(n).map((b) => b.used))).toBeLessThanOrEqual(50 - 15 + 12);
    await run(t, 5);
    expect(notifs(t)).toHaveLength(2); // the customer messages, each once
    const out = sends(e).map((s) => s.message);
    expect(out.filter((m) => m.includes('📦 GPT Plus'))).toHaveLength(1); // the owner «2»
  });
});

describe('Eitaa: review fixes', () => {
  const pausedCustomer = (t: TestEnv) =>
    q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER);

  it('a bridge reply «2» whose echo is polled before the send returns is not taken for an owner keyword', async () => {
    const { t, e } = await setup();
    incoming(e, [[1, 'سلام']]);
    ack(e, 50);
    await t.cron(); // the menu
    const notif = one(t.monshiDb, 'SELECT message_id FROM notify_links WHERE recipient_chat_id = ?', OWNER.id).message_id;
    let rowsAtEcho: any[] = [];
    e.respond('messages.sendMessage', async () => {
      // the fast poller sees the echo while the bridge is still waiting for Eitaa
      rowsAtEcho = q(t.monshiDb, "SELECT telegram_message_id AS mid, text FROM messages WHERE direction = 'owner'");
      e.respond('updates.getDifference', difference(++pts, [eMsg(88, peerUser(CUSTOMER), '2', true)], [eUser(CUSTOMER, 'علی', 'ali_e')]));
      await pollEitaa(t.apps().monshi!);
      return { _: 'updateShortSentMessage', flags: 2, id: 88, pts: 1, pts_count: 1, date: 1 };
    });
    const upd = textUpdate(OWNER, '2');
    upd.message.reply_to_message = { message_id: notif, date: 0, chat: { id: OWNER.id, type: 'private' } };
    await t.send('monshi', upd);
    expect(rowsAtEcho).toHaveLength(1);
    expect(rowsAtEcho[0].mid).toBeLessThan(0); // stored before the send
    expect(sends(e)).toHaveLength(2); // the menu and the bridge reply, no product card
    expect(sends(e)[1].message).toBe('2');
    expect(q(t.monshiDb, "SELECT telegram_message_id AS mid FROM messages WHERE direction = 'owner'")).toEqual([{ mid: 88 }]);
  });

  it('a failed bridge send leaves no owner row', async () => {
    const { t, e } = await setup({ auto: false });
    incoming(e, [[1, 'سلام']]);
    await t.cron();
    const notif = one(t.monshiDb, 'SELECT message_id FROM notify_links WHERE recipient_chat_id = ?', OWNER.id).message_id;
    e.respond('messages.sendMessage', { _: 'rpc_error', error_code: 400, error_message: 'MESSAGE_EMPTY' });
    const upd = textUpdate(OWNER, 'جواب');
    upd.message.reply_to_message = { message_id: notif, date: 0, chat: { id: OWNER.id, type: 'private' } };
    await t.send('monshi', upd);
    expect(q(t.monshiDb, "SELECT 1 FROM messages WHERE direction = 'owner'")).toHaveLength(0);
    expect(t.tg.texts(OWNER.id).some((x) => x.includes('نرسید'))).toBe(true);
  });

  it('the «💤» stop button stops keyword replies too; the owner\'s own keyword still works; resume ends it', async () => {
    const { t, e } = await setup();
    pausedCustomer(t); menuSentRecently(t);
    await t.send('monshi', callbackUpdate(OWNER, 'pause_chat:' + -CUSTOMER));
    expect(ownerPaused(t)).toBeTruthy();
    incoming(e, [[1, '2']]);
    await t.cron();
    expect(sends(e)).toHaveLength(0);
    expect(notifs(t)[0]).toContain('پیام جدید');
    // the owner typing a keyword is a direct request: answered
    e.respond('updates.getDifference', difference(++pts, [eMsg(2, peerUser(CUSTOMER), '1', true)], [eUser(CUSTOMER, 'علی', 'ali_e')]));
    ack(e, 3);
    await t.cron();
    expect(sends(e)).toHaveLength(1);
    // the owner typing by hand afterwards does not turn the stop into the soft pause
    e.respond('updates.getDifference', difference(++pts, [eMsg(4, peerUser(CUSTOMER), 'سلام، در خدمتم', true)]));
    await t.cron();
    incoming(e, [[5, 'قیمت']]);
    await t.cron();
    expect(sends(e)).toHaveLength(1);
    // resume → keywords answered again, and a later automatic pause is the soft one
    await t.send('monshi', callbackUpdate(OWNER, 'resume_chat:' + -CUSTOMER));
    expect(ownerPaused(t)).toBeNull();
    expect(q(t.monshiDb, "SELECT 1 FROM app_state WHERE key LIKE 'chat_stop:%'")).toHaveLength(0);
    e.respond('updates.getDifference', difference(++pts, [eMsg(6, peerUser(CUSTOMER), 'یه لحظه', true)]));
    await t.cron();
    expect(ownerPaused(t)).toBeTruthy();
    incoming(e, [[7, 'قیمت']]);
    ack(e, 8);
    await t.cron();
    expect(sends(e)).toHaveLength(2);
    expect(sends(e)[1].message).toContain('🛍 محصولات امروز');
  });

  it('an expired stop no longer blocks keywords during a later automatic pause, and its marker is removed', async () => {
    const { t, e } = await setup();
    pausedCustomer(t); menuSentRecently(t);
    q(t.monshiDb, "INSERT INTO app_state (key, value) VALUES (?, '2000-01-01T00:00:00.000000+00:00')", 'chat_stop:' + -CUSTOMER);
    q(t.monshiDb, "UPDATE customers SET automation_paused_until = '2999-01-01T00:00:00.000000+00:00' WHERE chat_id = ?", -CUSTOMER);
    incoming(e, [[1, '2']]);
    ack(e, 50);
    await t.cron();
    expect(sends(e)).toHaveLength(1);
    expect(q(t.monshiDb, "SELECT 1 FROM app_state WHERE key LIKE 'chat_stop:%'")).toHaveLength(0);
  });

  it('/resume_chat also ends a stop', async () => {
    const { t, e } = await setup();
    pausedCustomer(t); menuSentRecently(t);
    await t.send('monshi', callbackUpdate(OWNER, 'pause_chat:' + -CUSTOMER));
    await t.send('monshi', textUpdate(OWNER, '/resume_chat ' + -CUSTOMER));
    expect(q(t.monshiDb, "SELECT 1 FROM app_state WHERE key LIKE 'chat_stop:%'")).toHaveLength(0);
    incoming(e, [[1, '2']]);
    ack(e, 50);
    await t.cron();
    expect(sends(e)).toHaveLength(1);
  });
});
