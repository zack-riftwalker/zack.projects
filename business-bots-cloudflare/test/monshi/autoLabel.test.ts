import { describe, expect, it } from 'vitest';
import { makeTestEnv, OWNER } from '../helpers/env';
import { businessMessageUpdate, callbackUpdate } from '../helpers/updates';
import { q } from '../helpers/seed';
import { CUST, addFaq, answeredBy, businessReplies, connect, fakeGemini, rawBusinessReplies, setHours, setSetting } from '../helpers/monshi';
import { AUTO_REPLY_FOOTER, MAX_MESSAGE_CHARS, withAutoFooter } from '../../src/monshi/autoLabel';

describe('auto-reply label', () => {
  it('the footer is exactly «\\n\\n🤖 پاسخ خودکار ربات» and is added once', () => {
    expect(AUTO_REPLY_FOOTER).toBe('\n\n🤖 پاسخ خودکار ربات');
    expect(withAutoFooter('سلام').text).toBe('سلام\n\n🤖 پاسخ خودکار ربات');
    expect(withAutoFooter(withAutoFooter('سلام').text).text).toBe('سلام\n\n🤖 پاسخ خودکار ربات');
  });

  it('entities keep their offsets (the footer is appended); a too-long body is shortened, the footer stays, entities are clipped', () => {
    const ents = [{ type: 'bold', offset: 0, length: 4 }];
    expect(withAutoFooter('عنوان\nمتن', ents).entities).toEqual(ents);
    const long = 'ا'.repeat(MAX_MESSAGE_CHARS + 50);
    const r = withAutoFooter(long, [{ type: 'bold', offset: 10, length: MAX_MESSAGE_CHARS }]);
    expect(r.text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(r.text.endsWith(AUTO_REPLY_FOOTER)).toBe(true);
    const bodyLen = r.text.length - AUTO_REPLY_FOOTER.length;
    expect(r.entities[0].offset + r.entities[0].length).toBeLessThanOrEqual(bodyLen);
    // an emoji is never cut in half
    const emoji = withAutoFooter('😀'.repeat(MAX_MESSAGE_CHARS)).text;
    expect(emoji.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(/[\ud800-\udbff]…/.test(emoji)).toBe(false);
  });

  it('FAQ answer, greeting and after-hours ack all carry it; the stored «out» message is what was sent', async () => {
    const t = makeTestEnv({ store: false });
    await connect(t);
    setHours(t, 'closed');
    addFaq(t, { question: 'گارانتی دارید؟', answer: 'بله ۷ روز', keywords: 'گارانتی, ضمانت' });
    await t.send('monshi', businessMessageUpdate(CUST, 'گارانتی ضمانت دارید؟'));
    const sent = rawBusinessReplies(t, CUST.id);
    expect(sent).toContain('بله ۷ روز' + AUTO_REPLY_FOOTER);
    expect(sent[0]).toContain('خوش آمدید'); // the greeting comes first and carries it too
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(sent.every((x) => x.endsWith(AUTO_REPLY_FOOTER))).toBe(true);
    const out = q(t.monshiDb, "SELECT text FROM messages WHERE chat_id = ? AND direction = 'out'", CUST.id).map((r) => r.text);
    expect(out).toContain('بله ۷ روز' + AUTO_REPLY_FOOTER);
  });

  it('a staff tap on «📚 FAQ» sends the plain answer, without the label', async () => {
    const t = makeTestEnv({ store: false });
    await connect(t);
    const id = addFaq(t, { question: 'q', answer: 'جواب دستی', keywords: 'ایکس' });
    await t.send('monshi', callbackUpdate(OWNER, `hfaq:${CUST.id}:${id}`));
    expect(rawBusinessReplies(t, CUST.id)).toEqual(['جواب دستی']);
  });
});

describe('FAQ relevance check before a keyword-matched answer', () => {
  async function setup(g: ReturnType<typeof fakeGemini>) {
    const t = makeTestEnv({ store: false, gemini: true, fetch: g.fetch });
    await connect(t);
    setSetting(t, 'greeting_enabled', '0');
    setHours(t, 'open');
    addFaq(t, { question: 'قیمت جمینای', answer: 'جمینای ۳۰۰ هزار', keywords: 'جمینای, پرو' });
    return t;
  }
  const ask = (t: Awaited<ReturnType<typeof setup>>) => t.send('monshi', businessMessageUpdate(CUST, 'جمینای پرو را از کجا بخرم؟'));

  it('relevant → the FAQ answer is sent (one extra low-token call with message, question and answer)', async () => {
    const g = fakeGemini({ relevance: [true] });
    const t = await setup(g);
    await ask(t);
    expect(businessReplies(t, CUST.id)).toEqual(['جمینای ۳۰۰ هزار']);
    expect(g.relevanceCalls()).toHaveLength(1);
    const prompt = g.relevanceCalls()[0].body.contents[0].parts[0].text;
    expect(prompt).toContain('جمینای پرو را از کجا بخرم؟');
    expect(prompt).toContain('قیمت جمینای');
    expect(prompt).toContain('جمینای ۳۰۰ هزار');
    expect(answeredBy(t, CUST.id)).toEqual(['faq']);
  });

  it('not relevant → nothing is sent and the message takes the no-match path (recorded as unanswered)', async () => {
    const g = fakeGemini({ relevance: [false] });
    const t = await setup(g);
    await ask(t);
    expect(businessReplies(t, CUST.id)).toEqual([]);
    expect(answeredBy(t, CUST.id)).not.toContain('faq');
    expect(q(t.monshiDb, 'SELECT COUNT(*) AS n FROM unanswered').at(0)?.n ?? 0).toBeGreaterThan(0);
    expect(q(t.monshiDb, 'SELECT hit_count FROM faqs')[0].hit_count).toBe(0);
  });

  it('AI error → not sent (silence is the safe default)', async () => {
    const g = fakeGemini({ relevance: [new Error('boom'), new Error('boom')] }); // the primary and the retry on the fallback model both fail
    const t = await setup(g);
    await ask(t);
    expect(businessReplies(t, CUST.id)).toEqual([]);
    expect(g.relevanceCalls()).toHaveLength(2);
  });

  it('the decision is logged with the faq id', async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
    try {
      const g = fakeGemini({ relevance: [false] });
      const t = await setup(g);
      await ask(t);
    } finally {
      console.log = orig;
    }
    expect(logs.some((l) => /FAQ relevance: faq \d+ relevant=no/.test(l))).toBe(true);
  });

  it('Gemini switched off → pure keyword matching as before (no check)', async () => {
    const g = fakeGemini();
    const t = await setup(g);
    setSetting(t, 'gemini_enabled', '0');
    await ask(t);
    expect(businessReplies(t, CUST.id)).toEqual(['جمینای ۳۰۰ هزار']);
    expect(g.relevanceCalls()).toHaveLength(0);
  });

  it('(reviewer M4) Gemini outage: the FAQ classification failed → the relevance check is skipped and the keyword FAQ is sent as before', async () => {
    const g = fakeGemini({ failEmbeddings: true });
    const t = await setup(g);
    await ask(t);
    expect(businessReplies(t, CUST.id)).toEqual(['جمینای ۳۰۰ هزار']);
    expect(g.relevanceCalls()).toHaveLength(0);
  });

  it('(reviewer M4) an error on the relevance call → one retry on the fallback model that decides', async () => {
    const g = fakeGemini({ relevance: [new Error('429'), false] });
    const t = await setup(g);
    await ask(t);
    expect(g.relevanceCalls().map((c) => c.model)).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    expect(businessReplies(t, CUST.id)).toEqual([]); // the fallback said no
    const g2 = fakeGemini({ relevance: [new Error('503'), true] });
    const t2 = await setup(g2);
    await ask(t2);
    expect(businessReplies(t2, CUST.id)).toEqual(['جمینای ۳۰۰ هزار']);
  });

  it('(reviewer M4) both relevance calls fail: a strong keyword match (score ≥ 3) is still sent, a weak one is not', async () => {
    const g = fakeGemini({ relevance: [new Error('x'), new Error('x'), new Error('x'), new Error('x')] });
    const t = await setup(g);
    addFaq(t, { question: 'اشتراک چت', answer: 'جواب قوی', keywords: 'جمینای, پرو, اشتراک' });
    await t.send('monshi', businessMessageUpdate(CUST, 'جمینای پرو اشتراک را از کجا بخرم؟')); // 3 specific keywords
    expect(businessReplies(t, CUST.id)).toEqual(['جواب قوی']);
    await t.send('monshi', businessMessageUpdate({ id: 7002, first_name: 'B' }, 'جمینای پرو را از کجا بخرم؟')); // 2 keywords of the first FAQ
    expect(businessReplies(t, 7002)).toEqual([]);
  });
});
