import { describe, expect, it, vi } from 'vitest';
import { makeTestEnv, OWNER } from '../helpers/env';
import { businessMessageUpdate, textUpdate } from '../helpers/updates';
import { q } from '../helpers/seed';
import { CUST, addFaq, answeredBy, connect, fakeGemini, getSetting, rawBusinessReplies, setHours, setSetting } from '../helpers/monshi';
import { AUTO_REPLY_FOOTER } from '../../src/monshi/autoLabel';
import { extractPrices, isSensitiveQuery, storeInfoError, validateAnswer, type Grounding } from '../../src/monshi/services/assistant';
import { GENERATION_MODEL } from '../../src/monshi/services/gemini';

const fa = (n: number) => n.toLocaleString('fa-IR');
const call = (name: string, args: any) => [{ functionCall: { name, args } }];
const final = (o: object) => [{ text: JSON.stringify(o) }];
const grounding = (prices: number[], ids: number[] = [1], quotable = ''): Grounding => ({ prices: new Set(prices), productIds: new Set(ids), quotable });

describe('assistant: model', () => {
  it('uses gemini-3.5-flash-lite', () => expect(GENERATION_MODEL).toBe('gemini-3.5-flash-lite'));
});

describe('assistant: validator', () => {
  const ok = (text: string, g = grounding([2490000, 300000])) => validateAnswer(text, [1], g);
  it('accepts a price copied exactly in every common form', () => {
    for (const t of ['قیمت ۲٬۴۹۰٬۰۰۰ تومان', 'قیمت ۲,۴۹۰,۰۰۰ تومان', 'قیمت 2,490,000 تومان', 'قیمت 2.490.000 تومان', 'قیمت ۲.۴۹ میلیون تومان', 'قیمت ۲۴۹۰ هزار تومان', 'قیمت ۲۴۹۰۰۰۰', 'قیمت ۳۰۰ هزار تومان', 'قیمت ۲٫۴۹ میلیون'.replace('٫', '.')]) {
      expect(ok(t), t).toMatchObject({ ok: true });
    }
  });
  it('rejects a price the tools did not return, in any form', () => {
    for (const t of ['قیمت ۲٬۴۹۱٬۰۰۰ تومان', 'قیمت 250 هزار تومان', 'قیمت ۲.۵ میلیون', 'فقط ۹۹۰۰۰۰', 'قیمت 3000000 ریال']) {
      expect(ok(t).ok, t).toBe(false);
    }
  });
  it('rejects ambiguous formats conservatively (decimal without unit, odd separators)', () => {
    expect(ok('قیمت 2.49').reasons.join()).toContain('ambiguous_number');
    expect(ok('قیمت 2,49,0000').ok).toBe(false);
  });
  it('small numbers without a price unit are fine (days, counts); with a unit they are prices', () => {
    expect(ok('گارانتی ۳۰ روزه برای ۲ نفر').ok).toBe(true);
    expect(ok('فقط ۵۰۰ تومان').ok).toBe(false);
  });
  it('prices quoted from the store info / FAQ text are allowed', () => {
    expect(ok('هزینه ارسال ۱۵٬۰۰۰ تومان', grounding([], [1], 'ارسال ۱۵۰۰۰ تومان')).ok).toBe(true);
  });
  it('rejects a card-like number, IBAN, foreign links and ids the tools never returned', () => {
    expect(ok('کارت ۶۰۳۷-۹۹۷۱-۱۲۳۴-۵۶۷۸').reasons).toContain('card_number');
    expect(ok('6037 9971 1234 5678').reasons).toContain('card_number');
    expect(ok('شبا IR12 3456 7890 1234 5678 9012 34').reasons).toContain('card_number');
    expect(ok('بخر: https://shop.example.com/x').reasons).toContain('link');
    expect(ok('بخر t.me/somebot').reasons).toContain('link');
    expect(validateAnswer('سلام', [99], grounding([])).reasons).toContain('unknown_product_id');
  });
  it('an availability claim needs a product from a tool', () => {
    expect(validateAnswer('بله موجود است', [], grounding([], [])).reasons).toContain('availability_without_tool');
    expect(validateAnswer('بله موجود است', [1], grounding([], [1])).ok).toBe(true);
    expect(validateAnswer('فعلاً ناموجود است', [], grounding([], [])).ok).toBe(false);
  });
  it('extractPrices understands units', () => {
    expect(extractPrices('۲.۴۹ میلیون و ۳۰۰ هزار و ۱۲٬۰۰۰ تومان').values).toEqual([2490000, 300000, 12000]);
  });
});

describe('assistant: store info', () => {
  it('rejects card numbers / IBAN and texts over 3000 characters', () => {
    expect(storeInfoError('تحویل ۱۵ دقیقه')).toBeNull();
    expect(storeInfoError('کارت: 6037 9971 1234 5678')).toContain('شماره‌کارت');
    expect(storeInfoError('کارت ۶۰۳۷۹۹۷۱۱۲۳۴۵۶۷۸')).toContain('شماره‌کارت');
    expect(storeInfoError('شبا IR120120000000012345678901')).toContain('شبا');
    expect(storeInfoError('ا'.repeat(3001))).toContain('3001');
  });
  it('/store_info shows, sets, replies-to and clears it; refuses a card number', async () => {
    const t = makeTestEnv({ store: false, gemini: true, fetch: fakeGemini().fetch });
    await t.send('monshi', textUpdate(OWNER, '/store_info'));
    expect(t.tg.texts(OWNER.id).at(-1)).toContain('هنوز اطلاعاتی ثبت نشده');
    await t.send('monshi', textUpdate(OWNER, '/store_info تحویل بین ۱۰ تا ۳۰ دقیقه است'));
    expect(getSetting(t, 'store_info')).toBe('تحویل بین ۱۰ تا ۳۰ دقیقه است');
    await t.send('monshi', textUpdate(OWNER, '/store_info'));
    expect(t.tg.texts(OWNER.id).at(-1)).toContain('تحویل بین ۱۰ تا ۳۰ دقیقه است');
    await t.send('monshi', textUpdate(OWNER, '/store_info کارت 6037-9971-1234-5678'));
    expect(t.tg.texts(OWNER.id).at(-1)).toContain('شماره‌کارت');
    expect(getSetting(t, 'store_info')).toBe('تحویل بین ۱۰ تا ۳۰ دقیقه است');
    await t.send('monshi', textUpdate(OWNER, '/store_info clear'));
    expect(getSetting(t, 'store_info')).toBe('');
  });
});

describe('assistant: sensitive keywords', () => {
  it('discount, refund, complaints, payment trouble and «talk to the admin» are sensitive', () => {
    for (const x of ['تخفیف میدید؟', 'میخوام پولمو پس بگیرم', 'بازپرداخت', 'شکایت دارم', 'پرداخت ناموفق شد', 'پولم کم شد', 'میخوام با ادمین حرف بزنم', 'ارزونتر نمیشه؟']) expect(isSensitiveQuery(x), x).toBe(true);
    for (const x of ['قیمت جمینای چنده؟', 'گارانتی دارید؟']) expect(isSensitiveQuery(x), x).toBe(false);
  });
});

async function setup(g: ReturnType<typeof fakeGemini>) {
  const t = makeTestEnv({ store: true, gemini: true, fetch: g.fetch });
  await connect(t);
  setSetting(t, 'greeting_enabled', '0');
  setSetting(t, 'gemini_enabled', '0'); // the FAQ selector is off: the keyword/no-match path leads to the assistant
  setHours(t, 'open');
  q(t.storeDb, `INSERT INTO customer_products (name, price, is_available, option_label) VALUES ('GPT Plus', 2490000, 1, 'یک‌ماهه'), ('کلود', 900000, 0, NULL)`);
  q(t.storeDb, 'INSERT INTO product_warranties (product_id, days, price) VALUES (1, 30, 2790000)');
  return t;
}
const ask = (t: Awaited<ReturnType<typeof setup>>, text = 'GPT Plus یک ماهه را دارید؟') => t.send('monshi', businessMessageUpdate(CUST, text));

describe('assistant: pipeline', () => {
  const answer = (text: string, ids = [1], topic = 'price_stock') => final({ action: 'answer', text, used_product_ids: ids, topic });

  it('tool loop: search → get_product → validated answer, with the footer; prices come from the tools', async () => {
    const g = fakeGemini({ assistant: [call('search_products', { query: 'GPT' }), call('get_product', { id: 1 }), answer(`GPT Plus یک‌ماهه ${fa(2490000)} تومان است و موجود است.`)] });
    const t = await setup(g);
    setSetting(t, 'assistant_enabled', '1');
    setSetting(t, 'store_info', 'تحویل بین ۱۰ تا ۳۰ دقیقه');
    await ask(t);
    expect(rawBusinessReplies(t, CUST.id)).toEqual([`GPT Plus یک‌ماهه ${fa(2490000)} تومان است و موجود است.` + AUTO_REPLY_FOOTER]);
    expect(answeredBy(t, CUST.id)).toEqual(['assistant']);
    expect(g.assistantCalls()).toHaveLength(3);
    const first = g.assistantCalls()[0].body;
    expect(first.systemInstruction.parts[0].text).toContain('تحویل بین ۱۰ تا ۳۰ دقیقه'); // the store info is in the prompt
    expect(first.tools[0].functionDeclarations.map((d: any) => d.name)).toEqual(['search_products', 'get_product', 'search_faq', 'order_status']);
    expect(g.assistantCalls()[0].model).toBe('gemini-3.5-flash-lite');
    // the tool results went back to the model
    const fr = g.assistantCalls()[1].body.contents.at(-1).parts[0].functionResponse;
    expect(fr.name).toBe('search_products');
    expect(JSON.stringify(fr.response)).toContain('2490000');
  });

  it('a wrong price is not sent: handoff (the owner is notified, the message is recorded as unanswered)', async () => {
    const g = fakeGemini({ assistant: [call('search_products', { query: 'GPT' }), answer(`قیمتش ${fa(2000000)} تومان است`)] });
    const t = await setup(g);
    setSetting(t, 'assistant_enabled', '1');
    await ask(t);
    expect(rawBusinessReplies(t, CUST.id)).toEqual([]);
    expect(q(t.monshiDb, 'SELECT COUNT(*) AS n FROM unanswered')[0].n).toBeGreaterThan(0);
    expect(t.tg.texts(OWNER.id).length).toBeGreaterThan(0);
  });

  it('a product id no tool returned, a model handoff, bad JSON and an AI error are all handoffs', async () => {
    const cases: Array<any[] | Error>[] = [
      [call('search_products', { query: 'GPT' }), answer('بله', [7])],
      [final({ action: 'handoff', text: '', used_product_ids: [], topic: 'other' })],
      [[{ text: 'not json' }]],
      [new Error('boom')],
      [final({ action: 'answer', text: 'سلام', used_product_ids: [], topic: 'whatever' })],
    ];
    for (const c of cases) {
      const g = fakeGemini({ assistant: c });
      const t = await setup(g);
      setSetting(t, 'assistant_enabled', '1');
      await ask(t);
      expect(rawBusinessReplies(t, CUST.id)).toEqual([]);
    }
  });

  it('tool errors go to the model as {error}; the loop stops after 4 tool rounds', async () => {
    const g = fakeGemini({ assistant: [call('get_product', { id: 999 }), call('nope', {}), call('search_faq', { query: 'x' }), call('order_status', {}), answer('سلام، چطور کمک کنم؟', [], 'greeting')] });
    const t = await setup(g);
    setSetting(t, 'assistant_enabled', '1');
    await ask(t, 'سلام');
    expect(g.assistantCalls()).toHaveLength(5);
    expect(JSON.stringify(g.assistantCalls()[1].body.contents.at(-1))).toContain('product not found');
    expect(JSON.stringify(g.assistantCalls()[2].body.contents.at(-1))).toContain('unknown tool');
    expect(g.assistantCalls()[4].body.tools).toBeUndefined(); // the last round has no tools: it must answer
    expect(rawBusinessReplies(t, CUST.id)).toEqual(['سلام، چطور کمک کنم؟' + AUTO_REPLY_FOOTER]);
  });

  it('order_status only sees this chat\'s own open order', async () => {
    const g = fakeGemini({ assistant: [call('order_status', {}), answer('سفارش شما در حال آماده‌سازی است.', [], 'order')] });
    const t = await setup(g);
    setSetting(t, 'assistant_enabled', '1');
    await ask(t, 'سفارشم چی شد');
    expect(JSON.stringify(g.assistantCalls()[1].body.contents.at(-1))).toContain('no open order');
  });

  it('disabled (the default) → Gemini is never asked, the old path runs', async () => {
    const g = fakeGemini({ assistant: [answer('نباید برسد')] });
    const t = await setup(g);
    await ask(t);
    expect(g.assistantCalls()).toHaveLength(0);
    expect(rawBusinessReplies(t, CUST.id)).toEqual([]);
    expect(q(t.monshiDb, 'SELECT COUNT(*) AS n FROM unanswered')[0].n).toBeGreaterThan(0);
  });

  it('sensitive messages never reach Gemini and go to the owner', async () => {
    const g = fakeGemini({ assistant: [answer('نباید برسد')] });
    const t = await setup(g);
    setSetting(t, 'assistant_enabled', '1');
    await ask(t, 'تخفیف میدید؟');
    expect(g.assistantCalls()).toHaveLength(0);
    expect(rawBusinessReplies(t, CUST.id)).toEqual([]);
    expect(t.tg.texts(OWNER.id).length).toBeGreaterThan(0);
  });

  it('a matching FAQ is answered by the FAQ path first (the assistant is not asked)', async () => {
    const g = fakeGemini({ assistant: [answer('نباید برسد')] });
    const t = await setup(g);
    setSetting(t, 'assistant_enabled', '1');
    addFaq(t, { question: 'گارانتی دارید؟', answer: 'بله ۷ روز', keywords: 'گارانتی, ضمانت' });
    await ask(t, 'گارانتی ضمانت دارید؟');
    expect(g.assistantCalls()).toHaveLength(0);
    expect(rawBusinessReplies(t, CUST.id)[0]).toBe('بله ۷ روز' + AUTO_REPLY_FOOTER);
  });

  it('logs one line per run', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const g = fakeGemini({ assistant: [call('search_products', { query: 'GPT' }), answer(`قیمت ${fa(2490000)} تومان`)] });
      const t = await setup(g);
      setSetting(t, 'assistant_enabled', '1');
      await ask(t);
      const lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('[Assistant]'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/topic=price_stock tools=search_products validator=ok → sent/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('assistant: /assistant and /ask_test', () => {
  it('/assistant on|off toggles the setting (default off)', async () => {
    const t = makeTestEnv({ store: false, gemini: true, fetch: fakeGemini().fetch });
    await t.send('monshi', textUpdate(OWNER, '/assistant'));
    expect(t.tg.texts(OWNER.id).at(-1)).toContain('خاموش');
    await t.send('monshi', textUpdate(OWNER, '/assistant on'));
    expect(getSetting(t, 'assistant_enabled')).toBe('1');
    await t.send('monshi', textUpdate(OWNER, '/assistant off'));
    expect(getSetting(t, 'assistant_enabled')).toBe('0');
  });

  it('/ask_test runs the whole pipeline while the assistant is OFF, shows answer + tools + verdict, sends nothing to customers', async () => {
    const g = fakeGemini({ assistant: [call('search_products', { query: 'GPT' }), final({ action: 'answer', text: `قیمت ${fa(2490000)} تومان`, used_product_ids: [1], topic: 'price_stock' })] });
    const t = await setup(g);
    await t.send('monshi', textUpdate(OWNER, '/ask_test قیمت GPT چنده؟'));
    const out = t.tg.texts(OWNER.id).at(-1)!;
    expect(out).toContain(`قیمت ${fa(2490000)} تومان`);
    expect(out).toContain('search_products');
    expect(out).toContain('✅ تأیید');
    expect(out).toContain('price_stock');
    expect(t.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.business_connection_id)).toHaveLength(0);
  });

  it('/ask_test shows the validator rejection', async () => {
    const g = fakeGemini({ assistant: [final({ action: 'answer', text: 'قیمت ۱٬۰۰۰٬۰۰۰ تومان', used_product_ids: [], topic: 'price_stock' })] });
    const t = await setup(g);
    await t.send('monshi', textUpdate(OWNER, '/ask_test قیمت؟'));
    const out = t.tg.texts(OWNER.id).at(-1)!;
    expect(out).toContain('price_mismatch:1000000');
    expect(out).toContain('واگذاری به انسان');
  });
});
