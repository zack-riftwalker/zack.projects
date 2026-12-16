import { describe, expect, it } from 'vitest';
import { makeTestEnv, OWNER, type TestEnv } from '../helpers/env';
import { callbackUpdate, textUpdate } from '../helpers/updates';
import { one, q } from '../helpers/seed';
import { addFaq } from '../helpers/monshi';
import { utcIsoNow } from '../../src/lib/time';
import {
  buildExchanges, dedupeCandidates, LEARN_STATE_KEY, looksLikePrice, MAX_BATCH_CHARS, packBatch, parseCandidates, redact,
  type Candidate,
} from '../../src/monshi/services/faqLearn';

// ── pure helpers ─────────────────────────────────────────────────────────────
describe('faq-learn: redaction', () => {
  it('removes phones, cards, IBANs, emails, usernames, links and passwords', () => {
    const r = redact(
      'شماره من ۰۹۱۲۳۴۵۶۷۸۹ و +98 912 345 6789 کارت 6037-9911-2233-4455 شبا IR12 0570 0000 0000 1234 5678 90 ' +
      'ایمیل a.b@gmail.com آیدی @shop_admin لینک https://pay.example.com/x?token=abc رمز: Secret123 پسورد=xyz',
    );
    expect(r).not.toMatch(/912|6037|4455|gmail|shop_admin|example|Secret123|xyz/);
    for (const tag of ['[شماره]', '[کارت]', '[شبا]', '[ایمیل]', '[یوزرنیم]', '[لینک]', '[حذف]']) expect(r).toContain(tag);
  });

  it('keeps ordinary text, short numbers and prices', () => {
    expect(redact('قیمت اکانت ۳ ماهه ۴۵۰ هزار تومنه')).toBe('قیمت اکانت 3 ماهه 450 هزار تومنه');
    expect(redact('ارسال ۲ روزه است')).toBe('ارسال 2 روزه است');
  });

  it('masks phone / card / IBAN numbers in any common grouping and digit script, landlines and tg:// links', () => {
    for (const s of [
      '0912 345 67 89', '0912-345-67-89', '۰۹۱۲ ۳۴۵ ۶۷ ۸۹', '٠٩١٢-٣٤٥-٦٧-٨٩', '۰۹۱۲\u200c۳۴۵\u200c۶۷۸۹', '+98 912 345 67 89',
      '021-88776655', '۰۲۱ ۸۸۷۷ ۶۶۵۵', '6037  9975  1234  5678', '6037_9975_1234_5678',
      'شبا: 12 0570 0000 0000 1234 5678 90',
    ]) {
      const r = redact(s);
      expect(r, s).not.toMatch(/\d{3}/);
      expect(r, s).toMatch(/\[(شماره|کارت|شبا)\]/);
    }
    expect(redact('کانال tg://resolve?domain=myshop')).toBe('کانال [لینک]');
    expect(redact('رمزش abc123 هست')).toBe('رمزش [حذف] هست');
    expect(redact('password Secret99')).toBe('password [حذف]');
  });

  it('still keeps ordinary numbers, dates and prices after the wider digit matching', () => {
    expect(redact('قیمت ۱٬۲۰۰٬۰۰۰ تومن، ارسال ۲ تا ۳ روز، تاریخ 1403/09/20')).toBe('قیمت 1٬200٬000 تومن، ارسال 2 تا 3 روز، تاریخ 1403/09/20');
    expect(redact('رمز رو فراموش کردم')).toBe('رمز رو فراموش کردم');
    expect(redact('سفارش 12345 و 67890')).toBe('سفارش 12345 و 67890');
  });

  it('masks a bare 16-digit card and long tokens', () => {
    expect(redact('6037991122334455')).toBe('[کارت]');
    expect(redact('key sk_live_9f8a7b6c5d4e3f2a1b0c')).toBe('key [توکن]');
  });
});

const T0 = Date.parse('2026-11-01T10:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const row = (chat: number, id: number, direction: string, text: string, min: number) => ({ id, chat_id: chat, direction, text, received_at: at(min) });

describe('faq-learn: conversation → exchanges', () => {
  it('pairs consecutive customer messages with the owner reply that follows', () => {
    const ex = buildExchanges([
      row(1, 1, 'owner', 'سلام خوش اومدی', 0), // owner-initiated: dropped
      row(1, 2, 'in', 'سلام', 1),
      row(1, 3, 'in', 'ارسال دارید؟', 2),
      row(1, 4, 'owner', 'بله به همه جا', 3),
      row(1, 5, 'owner', 'دو روزه میرسه', 4),
      row(1, 6, 'in', 'گارانتی چی؟', 5),
      row(1, 7, 'owner', 'یک ماه', 6),
      row(1, 8, 'in', 'مرسی', 7), // never answered: dropped
    ]);
    expect(ex.map((e) => [e.question, e.answer])).toEqual([
      [['سلام', 'ارسال دارید؟'], ['بله به همه جا', 'دو روزه میرسه']],
      [['گارانتی چی؟'], ['یک ماه']],
    ]);
  });

  it('an owner message more than a day after the question is not its answer; a long silence starts a new question', () => {
    expect(buildExchanges([row(1, 1, 'in', 'هستید؟', 0), row(1, 2, 'owner', 'بله', 60 * 25)])).toEqual([]);
    const ex = buildExchanges([row(1, 1, 'in', 'قدیمی', 0), row(1, 2, 'in', 'جدید', 60 * 7), row(1, 3, 'owner', 'جواب', 60 * 7 + 1)]);
    expect(ex[0].question).toEqual(['جدید']);
  });

  it('redacts each message and clips very long ones', () => {
    const ex = buildExchanges([row(1, 1, 'in', 'کارتم 6037991122334455 ' + 'ا'.repeat(1000), 0), row(1, 2, 'owner', 'باشه', 1)]);
    expect(ex[0].question[0]).toMatch(/^کارتم \[کارت\]/);
    expect(ex[0].question[0].length).toBeLessThanOrEqual(401);
  });

  it('packBatch keeps whole chats within the limit and leaves a possibly-partial last chat for the next page', () => {
    const rows = [
      row(-5, 1, 'in', 'سوال ایتا', 0), row(-5, 2, 'owner', 'جواب ایتا', 1),
      row(3, 3, 'in', 'سوال الف', 0), row(3, 4, 'owner', 'جواب الف', 1),
      row(4, 5, 'in', 'سوال ب', 0), row(4, 6, 'owner', 'جواب ب', 1),
    ];
    const full = packBatch(rows, MAX_BATCH_CHARS, true);
    expect(full.used).toBe(4); // chat 4 may continue on the next page
    expect(full.text).toContain('سوال ایتا');
    expect(full.text).not.toContain('سوال ب');
    const last = packBatch(rows, MAX_BATCH_CHARS, false);
    expect(last.used).toBe(6);
    const tiny = packBatch(rows, 60, false);
    expect(tiny.used).toBe(2); // one chat per batch when only one fits
    expect(tiny.exchanges).toBe(1);
  });
});

describe('faq-learn: parsing Gemini output', () => {
  const item = { question: 'ارسال دارید؟', answer: 'بله، به همه شهرها', keywords: ['ارسال', 'پست'], frequency: 7, contains_price: false };

  it('reads the schema object, a bare array and fenced JSON', () => {
    expect(parseCandidates(JSON.stringify({ candidates: [item] }))).toEqual([item]);
    expect(parseCandidates(JSON.stringify([item]))).toEqual([item]);
    expect(parseCandidates('```json\n' + JSON.stringify({ candidates: [item] }) + '\n```')).toEqual([item]);
    expect(parseCandidates('Here you go: ' + JSON.stringify({ candidates: [item] }))).toEqual([item]);
  });

  it('recovers the complete items of a truncated response', () => {
    const full = JSON.stringify({ candidates: [item, { ...item, question: 'گارانتی دارید؟' }] });
    const cut = full.slice(0, full.lastIndexOf('گارانتی') + 5);
    expect(parseCandidates(cut).map((c) => c.question)).toEqual(['ارسال دارید؟']);
  });

  it('throws on output with nothing usable', () => {
    expect(() => parseCandidates('not json at all')).toThrow();
    expect(() => parseCandidates('{"foo": 1}')).toThrow();
    expect(() => parseCandidates('')).toThrow();
  });

  it('sanitises items: drops broken ones and customer-specific answers, fixes types, flags prices', () => {
    const out = parseCandidates(JSON.stringify({
      candidates: [
        { question: '', answer: 'x' },
        null,
        { question: 'شماره کارت؟', answer: 'به 6037991122334455 واریز کن', keywords: [], frequency: 3 },
        { question: 'قیمت اکانت پرو؟', answer: 'ماهی ۲۵۰ هزار تومن', keywords: 'پرو, اکانت', frequency: '4', contains_price: false },
        { question: 'تحویل کیه؟', answer: 'همون روز', keywords: ['تحویل', 'تحویل'], frequency: -2, contains_price: 'no' },
      ],
    }));
    expect(out).toEqual([
      { question: 'قیمت اکانت پرو؟', answer: 'ماهی 250 هزار تومن', keywords: ['پرو', 'اکانت'], frequency: 4, contains_price: true },
      { question: 'تحویل کیه؟', answer: 'همون روز', keywords: ['تحویل'], frequency: 1, contains_price: false },
    ]);
    expect(looksLikePrice('برای قیمت روز کلمه «قیمت» را بفرستید')).toBe(false);
  });
});

describe('faq-learn: dedupe', () => {
  const c = (question: string, frequency: number): Candidate => ({ question, answer: 'a', keywords: [], frequency, contains_price: false });
  it('drops questions matching existing FAQs, merges near-duplicates, sorts and caps', () => {
    const out = dedupeCandidates(
      [c('ارسال دارید؟', 3), c('گارانتی دارید', 5), c('گارانتی دارید؟', 2), c('ساعت کاری‌تون چنده؟', 1), c('روش پرداخت چیه', 4)],
      ['ساعت کاری تون چنده'],
      2,
    );
    expect(out.map((x) => [x.question, x.frequency])).toEqual([['گارانتی دارید', 7], ['روش پرداخت چیه', 4]]);
  });
});

// ── the job, end to end ─────────────────────────────────────────────────────
function fakeLearnGemini(responses: Array<string | number>) {
  const calls: { model: string; body: any }[] = [];
  const queue = [...responses];
  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    const body = JSON.parse(init.body);
    calls.push({ model: url.match(/models\/([^:]+):/)![1], body });
    const next = queue.shift() ?? JSON.stringify({ candidates: [] });
    if (typeof next === 'number') return new Response('{"error":"x"}', { status: next });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: next }] } }] }), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls, prompt: (i: number) => calls[i].body.contents[0].parts[0].text as string };
}

const cands = (...items: Array<Partial<Candidate> & { question: string }>) =>
  JSON.stringify({ candidates: items.map((i) => ({ answer: 'جواب ' + i.question, keywords: ['کلید'], frequency: 1, contains_price: false, ...i })) });

function seedMsg(t: TestEnv, chatId: number, direction: string, text: string, minutesAgo: number, type = 'text') {
  t.monshiDb.sqlite.prepare(
    'INSERT INTO messages (chat_id, telegram_message_id, direction, message_type, text, received_at, business_connection_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(chatId, Math.floor(Math.random() * 1e9), direction, type, text, utcIsoNow(new Date(Date.now() - minutesAgo * 60_000)), 'bc1');
}

/** `chats` small conversations (one exchange each) within the last few days. */
function seedChats(t: TestEnv, chats: number, longText = false) {
  for (let c = 1; c <= chats; c++) {
    const pad = longText ? ' ' + 'ب'.repeat(380) : '';
    seedMsg(t, c % 3 === 0 ? -c : 7000 + c, 'in', `ارسال دارید؟ کارتم 6037991122334455${pad}`, 3000 - c);
    seedMsg(t, c % 3 === 0 ? -c : 7000 + c, 'out', 'پیام خودکار ربات', 2999 - c);
    seedMsg(t, c % 3 === 0 ? -c : 7000 + c, 'owner', `بله عزیزم به همه جا میفرستیم${pad}`, 2998 - c);
  }
}

const learn = (t: TestEnv, arg = '') => t.send('monshi', textUpdate(OWNER, '/faq_learn' + (arg ? ' ' + arg : '')));
const tap = (t: TestEnv, data: string) => t.send('monshi', callbackUpdate(OWNER, data));
const lastOwnerText = (t: TestEnv) => t.tg.texts(OWNER.id).at(-1)!;
const lastEdit = (t: TestEnv) => t.tg.of('editMessageText').at(-1)!.payload;
const job = (t: TestEnv) => JSON.parse(one(t.monshiDb, 'SELECT value FROM app_state WHERE key = ?', LEARN_STATE_KEY)?.value ?? 'null');
const candidates = (t: TestEnv) => q(t.monshiDb, 'SELECT * FROM faq_candidates ORDER BY id');
const faqs = (t: TestEnv) => q(t.monshiDb, 'SELECT question, answer, keywords, enabled FROM faqs ORDER BY id');

async function setupJob(responses: Array<string | number>, opts: { chats?: number; longText?: boolean } = {}) {
  const g = fakeLearnGemini(responses);
  const t = makeTestEnv({ store: false, gemini: true, fetch: g.fetch });
  seedChats(t, opts.chats ?? 4, opts.longText);
  return { t, g };
}

async function runUntilDone(t: TestEnv, maxTicks = 10) {
  for (let i = 0; i < maxTicks && job(t)?.status === 'running'; i++) await t.cron();
}

describe('faq-learn: /faq_learn command', () => {
  it('without GEMINI_API_KEY says so in Persian and starts nothing', async () => {
    const t = makeTestEnv({ store: false });
    await learn(t);
    expect(lastOwnerText(t)).toContain('GEMINI_API_KEY');
    expect(job(t)).toBeNull();
  });

  it('starts a 30-day job by default, accepts a day count, refuses bad input, and reports a running job', async () => {
    const { t } = await setupJob([]);
    await learn(t, 'abc');
    expect(lastOwnerText(t)).toContain('فرمت: /faq_learn');
    await learn(t);
    expect(lastOwnerText(t)).toContain('تحلیل گفت‌وگوهای 30 روز اخیر شروع شد');
    expect(job(t)).toMatchObject({ status: 'running', phase: 'extract', days: 30 });
    await learn(t, '60');
    expect(lastOwnerText(t)).toContain('در حال انجام است');
    expect(job(t).days).toBe(30);
  });

  it('/faq_learn and /faq_review are in the help text', async () => {
    const t = makeTestEnv({ store: false });
    await t.send('monshi', textUpdate(OWNER, '/help'));
    expect(lastOwnerText(t)).toContain('/faq_learn');
    expect(lastOwnerText(t)).toContain('/faq_review');
  });
});

describe('faq-learn: the job', () => {
  it('extracts, merges, stores pending suggestions and sends the owner a summary and the first card', async () => {
    const { t, g } = await setupJob([
      cands({ question: 'ارسال دارید؟', frequency: 3 }, { question: 'قیمت پروی ماهانه؟', frequency: 1 }),
      cands({ question: 'ارسال دارید؟', frequency: 4, keywords: ['ارسال', 'پست'] }, { question: 'قیمت پرو؟', answer: 'ماهی ۲۵۰ هزار تومن', frequency: 2, contains_price: true }),
    ]);
    await learn(t, '60');
    t.tg.reset();
    await t.cron(); // extract (one batch: everything fits)
    expect(job(t)).toMatchObject({ status: 'running', phase: 'extract', batches: 1 });
    expect(candidates(t).map((c) => c.status)).toEqual(['raw', 'raw']);
    const transcript = g.prompt(0);
    expect(transcript).toContain('مشتری: ارسال دارید؟ کارتم [کارت]');
    expect(transcript).toContain('فروشنده: بله عزیزم');
    expect(transcript).not.toContain('6037');
    expect(transcript).not.toContain('پیام خودکار ربات'); // the bot's own rows are skipped
    expect(g.calls[0].body.systemInstruction.parts[0].text).toContain('برای قیمت روز کلمه «قیمت» را بفرستید');
    expect(g.calls[0].body.generationConfig.responseMimeType).toBe('application/json');
    expect(g.calls[0].model).toBe('gemini-3.5-flash-lite');

    await t.cron(); // no more rows → merge
    expect(g.calls).toHaveLength(2);
    expect(g.prompt(1)).toContain('"question":"ارسال دارید؟"');
    expect(job(t)).toMatchObject({ status: 'done', added: 2 });
    expect(candidates(t).map((c) => [c.question, c.status, c.frequency, c.contains_price])).toEqual([
      ['ارسال دارید؟', 'merged', 3, 0],
      ['قیمت پروی ماهانه؟', 'merged', 1, 0],
      ['ارسال دارید؟', 'pending', 4, 0],
      ['قیمت پرو؟', 'pending', 2, 1],
    ]);
    const texts = t.tg.texts(OWNER.id);
    expect(texts[0]).toContain('2 پیشنهاد آماده است');
    expect(texts[1]).toContain('❓ سوال: ارسال دارید؟');
    expect(texts[1]).toContain('🏷 کلیدواژه‌ها: ارسال, پست');
    expect(texts[1]).not.toContain('شامل قیمت');
    const markup = t.tg.of('sendMessage', OWNER.id).at(-1)!.payload.reply_markup.inline_keyboard;
    expect(markup.flat().map((b: any) => b.callback_data)).toEqual(['fl_ok:3', 'fl_ed:3', 'fl_no:3', 'fl_nx:3']);
    expect(faqs(t)).toEqual([]); // nothing is added without the owner

    await t.cron(); // finished job: nothing more happens
    expect(g.calls).toHaveLength(2);
  });

  it('a big run spans several ticks, resuming from the cursor (no message is sent twice)', async () => {
    const { t, g } = await setupJob([], { chats: 150, longText: true });
    await learn(t, '60');
    await runUntilDone(t);
    const extracts = g.calls.length; // no suggestions came back, so no merge call
    expect(extracts).toBeGreaterThanOrEqual(2);
    expect(job(t)).toMatchObject({ status: 'done', batches: extracts });
    const all = g.calls.slice(0, extracts).map((c) => c.body.contents[0].parts[0].text as string).join('\n');
    expect(all.match(/مشتری:/g)).toHaveLength(150);
    for (const c of g.calls.slice(0, extracts)) expect(c.body.contents[0].parts[0].text.length).toBeLessThanOrEqual(MAX_BATCH_CHARS);
  });

  it('drops suggestions that match an existing enabled FAQ or an earlier suggestion', async () => {
    const found = cands({ question: 'ارسال دارید؟' }, { question: 'گارانتی دارید؟' }, { question: 'رنگ دیگه دارید؟' });
    const { t } = await setupJob([found, found]);
    addFaq(t, { question: 'ارسال دارید', answer: 'بله' });
    t.monshiDb.sqlite.prepare("INSERT INTO faq_candidates (question, answer, status) VALUES ('گارانتی دارید', 'x', 'rejected')").run();
    await learn(t);
    await runUntilDone(t);
    expect(q(t.monshiDb, "SELECT question FROM faq_candidates WHERE status = 'pending'").map((r) => r.question)).toEqual(['رنگ دیگه دارید؟']);
  });

  it('a failing Gemini step is retried on the fallback model; after 3 failures the job stops and the owner is told', async () => {
    const { t, g } = await setupJob([500, 503, 500]);
    await learn(t);
    t.tg.reset();
    await t.cron();
    expect(job(t)).toMatchObject({ status: 'running', failures: 1 });
    await t.cron();
    await t.cron();
    expect(g.calls.map((c) => c.model)).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite']);
    expect(job(t).status).toBe('failed');
    expect(lastOwnerText(t)).toContain('تحلیل FAQ متوقف شد');
    expect(candidates(t)).toEqual([]);
    // a new run can start
    await learn(t);
    expect(job(t).status).toBe('running');
  });

  it('malformed output counts as a failure; a later good answer continues the job', async () => {
    const { t } = await setupJob(['oops not json', cands({ question: 'ارسال دارید؟' })]);
    await learn(t);
    await runUntilDone(t);
    expect(job(t)).toMatchObject({ status: 'done', added: 1 });
  });

  it('another tick holding the lease is not disturbed', async () => {
    const { t, g } = await setupJob([cands({ question: 'ارسال دارید؟' })]);
    await learn(t);
    q(t.monshiDb, "UPDATE app_state SET value = json_set(value, '$.lease_until', ?) WHERE key = ?", Date.now() + 60_000, LEARN_STATE_KEY);
    await t.cron();
    expect(g.calls).toHaveLength(0);
  });
});

describe('faq-learn: stuck jobs', () => {
  const patch = (t: TestEnv, obj: Record<string, unknown>) =>
    q(t.monshiDb, 'UPDATE app_state SET value = json_patch(value, ?) WHERE key = ?', JSON.stringify(obj), LEARN_STATE_KEY);

  it('a job older than 6 hours is stopped once and the owner is told to run /faq_learn again', async () => {
    const { t, g } = await setupJob([cands({ question: 'ارسال دارید؟' })]);
    await learn(t);
    patch(t, { started_at: Date.now() - 7 * 3600_000 });
    t.tg.reset();
    await t.cron();
    expect(g.calls).toHaveLength(0);
    expect(job(t)).toMatchObject({ status: 'failed', lease_until: 0 });
    expect(t.tg.texts(OWNER.id)).toHaveLength(1);
    expect(lastOwnerText(t)).toContain('یادگیری سؤال‌ها متوقف شد');
    expect(lastOwnerText(t)).toContain('/faq_learn');
    await t.cron();
    expect(t.tg.texts(OWNER.id)).toHaveLength(1); // told once
    await learn(t);
    expect(job(t).status).toBe('running');
  });

  it('a lease left by a tick that died counts as a failure; the third one stops the job', async () => {
    const { t, g } = await setupJob([500]);
    await learn(t);
    patch(t, { lease_until: Date.now() - 1000 }); // the previous tick died mid-step
    await t.cron(); // crash (1) + this Gemini error (2)
    expect(job(t)).toMatchObject({ status: 'running', failures: 2, lease_until: 0 });
    patch(t, { lease_until: Date.now() - 1000 }); // died again
    t.tg.reset();
    await t.cron();
    expect(g.calls).toHaveLength(1); // no new Gemini call
    expect(job(t).status).toBe('failed');
    expect(lastOwnerText(t)).toContain('تحلیل FAQ متوقف شد');
  });
});

describe('faq-learn: review', () => {
  it('✅ adds the FAQ through the shared path (enabled, embedding later, cache-safe); a double tap adds it once', async () => {
    const g = fakeLearnGemini([cands({ question: 'ارسال دارید؟', answer: 'بله به همه جا', keywords: ['ارسال', 'پست'], frequency: 5 })]);
    const t = makeTestEnv({ store: false, gemini: true, fetch: g.fetch });
    seedChats(t, 2);
    await learn(t);
    await runUntilDone(t);
    const id = q(t.monshiDb, "SELECT id FROM faq_candidates WHERE status = 'pending'")[0].id;
    await tap(t, `fl_ok:${id}`);
    await tap(t, `fl_ok:${id}`);
    expect(faqs(t)).toEqual([{ question: 'ارسال دارید؟', answer: 'بله به همه جا', keywords: 'ارسال, پست', enabled: 1 }]);
    expect(one(t.monshiDb, 'SELECT status, faq_id FROM faq_candidates WHERE id = ?', id)).toEqual({ status: 'approved', faq_id: 1 });
    expect(one(t.monshiDb, 'SELECT embedding FROM faqs').embedding).toBeNull();
    expect(t.tg.of('editMessageText').map((c) => c.payload.text.split('\n')[0])).toEqual(['✅ FAQ #1 افزوده شد و فعال است.', 'ℹ️ این پیشنهاد قبلاً بررسی شده.']);
  });

  it('❌ keeps the row as rejected, ⏭ moves on without changing anything, and the price warning shows', async () => {
    const three = cands({ question: 'ارسال دارید؟', frequency: 5 }, { question: 'قیمت پرو؟', answer: 'ماهی ۲۵۰ هزار تومن', frequency: 3 }, { question: 'گارانتی دارید؟', frequency: 2 });
    const g = fakeLearnGemini([three, three]); // extraction, then the merge
    const t = makeTestEnv({ store: false, gemini: true, fetch: g.fetch });
    seedChats(t, 2);
    await learn(t);
    await runUntilDone(t);
    const ids = q(t.monshiDb, "SELECT id FROM faq_candidates WHERE status = 'pending' ORDER BY id").map((r) => r.id);
    expect(ids).toHaveLength(3);
    t.tg.reset();

    await tap(t, `fl_nx:${ids[0]}`);
    expect(lastEdit(t).text).toContain('قیمت پرو؟');
    expect(lastEdit(t).text).toContain('⚠️ شامل قیمت است — قیمت‌ها ممکن است قدیمی شوند');
    await tap(t, `fl_no:${ids[1]}`);
    expect(lastEdit(t).text).toMatch(/^❌ رد شد\.[\s\S]*گارانتی دارید؟/);
    await tap(t, `fl_nx:${ids[2]}`); // wraps to the first pending one
    expect(lastEdit(t).text).toContain('ارسال دارید؟');
    expect(lastEdit(t).text).toContain('(2 مورد در انتظار بررسی)');
    expect(q(t.monshiDb, 'SELECT status FROM faq_candidates WHERE id IN (?, ?, ?) ORDER BY id', ...ids).map((r) => r.status)).toEqual(['pending', 'rejected', 'pending']);
    expect(faqs(t)).toEqual([]);

    // /faq_review resumes later
    await t.send('monshi', textUpdate(OWNER, '/faq_review'));
    expect(lastOwnerText(t)).toContain('ارسال دارید؟');
  });

  it('✏️ edits question/answer/keywords before adding («.» keeps the suggestion)', async () => {
    const g = fakeLearnGemini([cands({ question: 'ارسال دارید؟', answer: 'بله', keywords: ['ارسال'], frequency: 5 })]);
    const t = makeTestEnv({ store: false, gemini: true, fetch: g.fetch });
    seedChats(t, 2);
    await learn(t);
    await runUntilDone(t);
    const id = q(t.monshiDb, "SELECT id FROM faq_candidates WHERE status = 'pending'")[0].id;
    await tap(t, `fl_ed:${id}`);
    expect(lastEdit(t).text).toContain('سوال پیشنهادی:\nارسال دارید؟');
    await t.send('monshi', textUpdate(OWNER, '.'));
    expect(lastOwnerText(t)).toContain('جواب پیشنهادی:\nبله');
    await t.send('monshi', textUpdate(OWNER, 'بله، به همه شهرها با پست پیشتاز'));
    expect(lastOwnerText(t)).toContain('کلیدواژه‌های پیشنهادی: ارسال');
    await t.send('monshi', textUpdate(OWNER, 'ارسال, پست'));
    expect(faqs(t)).toEqual([{ question: 'ارسال دارید؟', answer: 'بله، به همه شهرها با پست پیشتاز', keywords: 'ارسال, پست', enabled: 1 }]);
    expect(one(t.monshiDb, 'SELECT status, faq_id FROM faq_candidates WHERE id = ?', id)).toEqual({ status: 'approved', faq_id: 1 });
    const texts = t.tg.texts(OWNER.id);
    expect(texts.at(-2)).toContain('✅ FAQ #1 ذخیره شد');
    expect(texts.at(-1)).toContain('همه پیشنهادها بررسی شد');
  });

  it('an error after the FAQ was inserted does not put the candidate back to pending (no duplicate FAQ on a re-tap)', async () => {
    const t = makeTestEnv({ store: false });
    t.monshiDb.sqlite.prepare("INSERT INTO faq_candidates (question, answer, keywords, status) VALUES ('ارسال دارید؟', 'بله', 'ارسال', 'pending')").run();
    // the approving → approved update fails once (e.g. a D1 hiccup) after the FAQ row was already written
    t.monshiDb.sqlite.exec("CREATE TABLE fail_once (n INTEGER); INSERT INTO fail_once VALUES (1);" +
      "CREATE TRIGGER fail_finish BEFORE UPDATE OF status ON faq_candidates WHEN NEW.status = 'approved' AND (SELECT COUNT(*) FROM fail_once) > 0 " +
      "BEGIN SELECT RAISE(ABORT, 'boom'); END;");
    await tap(t, 'fl_ok:1');
    t.monshiDb.sqlite.exec('DELETE FROM fail_once');
    await tap(t, 'fl_ok:1');
    expect(faqs(t)).toHaveLength(1);
    expect(one(t.monshiDb, 'SELECT status FROM faq_candidates WHERE id = 1').status).not.toBe('pending');
  });

  it('/faq_review with nothing pending, and notify-only accounts cannot press review buttons', async () => {
    const t = makeTestEnv({ store: false, notify: '6001' });
    await t.send('monshi', textUpdate(OWNER, '/faq_review'));
    expect(lastOwnerText(t)).toContain('هیچ پیشنهادی در انتظار بررسی نیست');
    t.monshiDb.sqlite.prepare("INSERT INTO faq_candidates (question, answer, status) VALUES ('سوال', 'جواب', 'pending')").run();
    await t.send('monshi', callbackUpdate({ id: 6001, first_name: 'N' }, 'fl_ok:1'));
    expect(faqs(t)).toEqual([]);
    expect(one(t.monshiDb, 'SELECT status FROM faq_candidates').status).toBe('pending');
  });

});
