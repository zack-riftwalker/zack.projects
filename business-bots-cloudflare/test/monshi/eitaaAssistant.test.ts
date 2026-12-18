import { describe, expect, it } from 'vitest';
import { makeTestEnv, OWNER, type TestEnv } from '../helpers/env';
import { textUpdate } from '../helpers/updates';
import { one, q } from '../helpers/seed';
import { decodeCall, difference, fakeEitaa as eitaaFake, eMsg, eUser, peerUser, state } from '../helpers/fakeEitaa';
import { fakeGemini } from '../helpers/monshi';
import { AUTO_REPLY_FOOTER } from '../../src/monshi/autoLabel';
import { autoReply, loadAutoState, MAX_ASSISTANT_RUNS_PER_POLL } from '../../src/monshi/eitaa/auto';
import { eitaaChatId } from '../../src/monshi/eitaa/client';

const NOTIFY = 6001;
const CUSTOMER = 555;
const ME = 69152770;
const fa = (n: number) => n.toLocaleString('fa-IR');
const call = (name: string, args: any) => [{ functionCall: { name, args } }];
const final = (o: object) => [{ text: JSON.stringify(o) }];

type E = ReturnType<typeof eitaaFake>;
type G = ReturnType<typeof fakeGemini>;

async function setup(g: G, opts: { assistant?: boolean; auto?: boolean } = {}): Promise<{ t: TestEnv; e: E }> {
  const e = eitaaFake();
  const fetchImpl = (async (input: any, init?: any) => (String(input).includes('generativelanguage') ? g.fetch(input, init) : e.fetch(input, init))) as typeof fetch;
  const t = makeTestEnv({ store: true, notify: String(NOTIFY), gemini: true, fetch: fetchImpl });
  e.respond('auth.sendCode', { _: 'auth.sentCode', flags: 0, type: { _: 'auth.sentCodeTypeApp', length: 5 }, phone_code_hash: 'h1' });
  e.respond('auth.signIn', { _: 'auth.authorization', flags: 0, token: 'SECRET-TOKEN', user: eUser(ME, 'پشتیبانی') });
  await t.send('monshi', textUpdate(OWNER, '/eitaa_login 09137780948'));
  e.respond('updates.getState', state(100));
  await t.send('monshi', textUpdate(OWNER, '/eitaa_code 12345'));
  t.tg.reset();
  q(t.monshiDb, "INSERT OR REPLACE INTO settings (key, value) VALUES ('eitaa_auto_enabled', ?)", opts.auto === false ? '0' : '1');
  if (opts.assistant !== false) q(t.monshiDb, "INSERT OR REPLACE INTO settings (key, value) VALUES ('assistant_enabled', '1')");
  q(t.storeDb, `INSERT INTO customer_products (name, price, is_available, eitaa_keyword) VALUES ('جمینای', 500000, 1, 'جمینای'), ('GPT Plus', 800000, 1, 'چت'), ('کلود', 900000, 0, 'کلود')`);
  // a known customer whose menu already went out: the first message is not answered by the menu
  q(t.monshiDb, "INSERT INTO customers (chat_id, first_seen_at, last_message_at) VALUES (?, '2026-01-01', '2026-01-01')", -CUSTOMER);
  q(t.monshiDb, "INSERT INTO reply_log (chat_id, reply_key, sent_at) VALUES (?, 'eitaa_menu_auto', '2999-01-01T00:00:00.000Z')", -CUSTOMER);
  return { t, e };
}

let pts = 100;
const incoming = (e: E, msgs: [number, string][], polls = 1, from = CUSTOMER) => {
  const d = difference(++pts, msgs.map(([id, text]) => eMsg(id, peerUser(from), text)), [eUser(from, 'علی', 'ali_e')]);
  e.respond('updates.getDifference', ...Array.from({ length: polls }, () => d));
};
const sends = (e: E) => e.calls.filter((c) => c.method === 'messages.sendMessage').map(decodeCall);
const ack = (e: E, ...ids: number[]) => e.respond('messages.sendMessage', ...ids.map((id) => ({ _: 'updateShortSentMessage', flags: 2, id, pts: 1, pts_count: 1, date: 1 })));
const notifs = (t: TestEnv) => t.tg.texts(OWNER.id).filter((x) => x.includes('📗'));
const assistantKeys = (t: TestEnv) => q(t.monshiDb, "SELECT reply_key FROM reply_log WHERE reply_key LIKE 'assistant:%'");
const QUESTION = 'GPT Plus یک ماهه رو دارید؟'; // four words: no keyword

describe('Eitaa: grounded assistant', () => {
  it('answers when nothing matched, through the usual send path (footer), marks the message answered, tells the owner', async () => {
    const g = fakeGemini({ assistant: [call('search_products', { query: 'GPT' }), final({ action: 'answer', text: `GPT Plus ${fa(800000)} تومان است و موجود است.`, used_product_ids: [2], topic: 'price_stock' })] });
    const { t, e } = await setup(g);
    incoming(e, [[1, QUESTION]]);
    ack(e, 50);
    await t.cron();
    expect(sends(e).map((s) => s.message)).toEqual([`GPT Plus ${fa(800000)} تومان است و موجود است.` + AUTO_REPLY_FOOTER]);
    expect(g.assistantCalls()).toHaveLength(2);
    expect(one(t.monshiDb, "SELECT answered_by AS a FROM messages WHERE direction = 'in' AND chat_id = ?", -CUSTOMER).a).toBe('assistant');
    expect(notifs(t)[0]).toContain('دستیار هوشمند');
    expect(assistantKeys(t)).toHaveLength(1);
  });

  it('a new customer still gets the menu first, then the answer', async () => {
    const g = fakeGemini({ assistant: [final({ action: 'answer', text: 'سلام، خوش آمدید.', used_product_ids: [], topic: 'greeting' })] });
    const { t, e } = await setup(g);
    q(t.monshiDb, 'DELETE FROM reply_log');
    incoming(e, [[1, QUESTION]]);
    ack(e, 50, 51);
    await t.cron();
    const out = sends(e);
    expect(out).toHaveLength(2);
    expect(out[0].message).toContain('🛍 محصولات امروز');
    expect(out[1].message).toBe('سلام، خوش آمدید.' + AUTO_REPLY_FOOTER);
  });

  it('off (default), paused chat, Eitaa auto-replies off, or global automation off → no assistant run', async () => {
    for (const mode of ['off', 'paused', 'eitaa_off', 'automation_off'] as const) {
      const g = fakeGemini({ assistant: [final({ action: 'answer', text: 'نباید برسد', used_product_ids: [], topic: 'other' })] });
      const { t, e } = await setup(g, { assistant: mode !== 'off', auto: mode !== 'eitaa_off' });
      if (mode === 'paused') q(t.monshiDb, "UPDATE customers SET automation_paused_until = '2999-01-01T00:00:00.000000+00:00' WHERE chat_id = ?", -CUSTOMER);
      if (mode === 'automation_off') q(t.monshiDb, "UPDATE settings SET value = '0' WHERE key = 'automation_enabled'");
      incoming(e, [[1, QUESTION]]);
      await t.cron();
      expect(g.assistantCalls(), mode).toHaveLength(0);
      expect(sends(e), mode).toHaveLength(0);
      expect(notifs(t), mode).toHaveLength(1); // the owner still hears of it
    }
  });

  it('a keyword reply wins: the assistant is not asked', async () => {
    const g = fakeGemini({ assistant: [final({ action: 'answer', text: 'نباید برسد', used_product_ids: [], topic: 'other' })] });
    const { t, e } = await setup(g);
    incoming(e, [[1, 'قیمت']]);
    ack(e, 50);
    await t.cron();
    expect(g.assistantCalls()).toHaveLength(0);
    expect(sends(e)[0].message).toContain('GPT Plus');
    expect(assistantKeys(t)).toHaveLength(0);
  });

  it('a sensitive message never reaches the assistant', async () => {
    const g = fakeGemini({ assistant: [final({ action: 'answer', text: 'نباید برسد', used_product_ids: [], topic: 'other' })] });
    const { t, e } = await setup(g);
    incoming(e, [[1, 'تخفیف میدید به من؟']]);
    await t.cron();
    expect(g.assistantCalls()).toHaveLength(0);
    expect(sends(e)).toHaveLength(0);
    expect(notifs(t)).toHaveLength(1);
  });

  it('a handoff falls through to the old behaviour: nothing sent, the claim is released, the owner is notified', async () => {
    const g = fakeGemini({ assistant: [final({ action: 'handoff', text: '', used_product_ids: [], topic: 'other' })] });
    const { t, e } = await setup(g);
    incoming(e, [[1, QUESTION]]);
    await t.cron();
    expect(sends(e)).toHaveLength(0);
    expect(assistantKeys(t)).toHaveLength(0); // released
    expect(notifs(t)).toHaveLength(1);
    expect(notifs(t)[0]).toContain('پیام جدید');
  });

  it('a failed Eitaa send releases the claim and the message is not lost (owner notified)', async () => {
    const g = fakeGemini({ assistant: [final({ action: 'answer', text: 'سلام', used_product_ids: [], topic: 'greeting' })] });
    const { t, e } = await setup(g);
    incoming(e, [[1, QUESTION]]);
    // no answer queued for messages.sendMessage → the send fails
    await t.cron();
    expect(assistantKeys(t)).toHaveLength(0);
    expect(notifs(t)).toHaveLength(1);
    expect(one(t.monshiDb, "SELECT answered_by AS a FROM messages WHERE direction = 'in' AND chat_id = ?", -CUSTOMER).a).not.toBe('assistant');
  });

  it('the same question again within the cooldown is not answered twice', async () => {
    const g = fakeGemini({ assistant: [final({ action: 'answer', text: 'جواب', used_product_ids: [], topic: 'faq' }), final({ action: 'answer', text: 'جواب دوم', used_product_ids: [], topic: 'faq' })] });
    const { t, e } = await setup(g);
    incoming(e, [[1, QUESTION]]);
    ack(e, 50);
    await t.cron();
    incoming(e, [[2, QUESTION]]);
    await t.cron();
    expect(sends(e)).toHaveLength(1);
    expect(g.assistantCalls()).toHaveLength(1);
  });

  it('chat ids cannot collide with Telegram: Eitaa chats are negative; each side sees only its own order, counters are per chat', async () => {
    expect(eitaaChatId(CUSTOMER)).toBe(-CUSTOMER);
    const g = fakeGemini({ assistant: [call('order_status', {}), final({ action: 'answer', text: 'سفارشی ندارید.', used_product_ids: [], topic: 'order' })] });
    const { t, e } = await setup(g);
    // a Telegram customer (positive id, even with the same digits) and ANOTHER Eitaa customer have open orders; this Eitaa customer has none
    q(t.monshiDb, "INSERT INTO orders (chat_id, title, status, created_at, updated_at) VALUES (?, 'سفارش تلگرام', 'paid', 'c', 'u')", CUSTOMER);
    q(t.monshiDb, "INSERT INTO orders (chat_id, title, status, created_at, updated_at) VALUES (?, 'سفارش ایتای دیگر', 'paid', 'c', 'u')", -999);
    incoming(e, [[1, 'وضعیت سفارش من چطوره']]);
    ack(e, 50);
    await t.cron();
    expect(JSON.stringify(g.assistantCalls()[1].body.contents.at(-1))).toContain('no open order');
    expect(JSON.stringify(g.assistantCalls()[1].body.contents.at(-1))).not.toContain('سفارش تلگرام');
    expect(q(t.monshiDb, "SELECT key FROM app_state WHERE key LIKE 'assistant_chat:-555:%'")).toHaveLength(1);
    expect(q(t.monshiDb, "SELECT key FROM app_state WHERE key LIKE 'assistant_chat:555:%'")).toHaveLength(0);
    // and the other way round: an Eitaa order is invisible to the Telegram side
    q(t.monshiDb, "INSERT INTO orders (chat_id, title, status, created_at, updated_at) VALUES (?, 'سفارش ایتای من', 'paid', 'c', 'u')", -CUSTOMER);
    const app = t.apps().monshi!;
    expect((await app.db.getLatestOpenOrderForChat(CUSTOMER))?.title).toBe('سفارش تلگرام');
    expect((await app.db.getLatestOpenOrderForChat(-CUSTOMER))?.title).toBe('سفارش ایتای من');
  });

  it('at most MAX_ASSISTANT_RUNS_PER_POLL runs per poll (the AutoState is per poll)', async () => {
    const g = fakeGemini({ assistant: Array.from({ length: 5 }, (_, i) => final({ action: 'answer', text: 'جواب ' + i, used_product_ids: [], topic: 'faq' })) });
    const { t, e } = await setup(g);
    const app = t.apps().monshi!;
    await app.db.saveEitaaPeer(String(CUSTOMER), '777');
    const st = (await loadAutoState(app))!;
    const { customer } = await app.db.upsertCustomer(-CUSTOMER, null, null, 'x');
    ack(e, 50, 51, 52);
    for (const text of ['سؤال شماره یک دارم', 'سؤال شماره دو دارم', 'سؤال شماره سه دارم']) await autoReply(app, st, { chatId: -CUSTOMER, text, type: 'text', isNew: false, customer });
    expect(sends(e)).toHaveLength(MAX_ASSISTANT_RUNS_PER_POLL);
    expect(st.assistantRuns).toBe(MAX_ASSISTANT_RUNS_PER_POLL);
  });

  it('too little budget left → silently the old behaviour', async () => {
    const g = fakeGemini({ assistant: [final({ action: 'answer', text: 'نباید برسد', used_product_ids: [], topic: 'other' })] });
    const { t, e } = await setup(g);
    incoming(e, [[1, QUESTION]]);
    const orig = t.deps.onBudget;
    t.deps.onBudget = (b) => { orig?.(b); b.take(b.remaining() - 36); }; // the poll's own message budget fits, the assistant's floor does not
    await t.cron();
    expect(g.assistantCalls()).toHaveLength(0);
    expect(notifs(t)).toHaveLength(1);
  });
});
