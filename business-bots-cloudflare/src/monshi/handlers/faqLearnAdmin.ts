/**
 * /faq_learn and /faq_review — the owner reviews FAQ suggestions extracted from past chats, one at a time.
 * Nothing is added to `faqs` without a tap on ✅ (or finishing the ✏️ edit); approval goes through saveNewFaq,
 * the same path as /faq_add. Owner-only (adminGuard; not in NOTIFY_ALLOWED_CALLBACK_PREFIXES).
 */
import type { MonshiApp } from '../../apps';
import { Markup } from '../../lib/markup';
import type { FaqCandidateRow } from '../db';
import { normalizeDigits } from '../normalize';
import { keywordsWarning, saveNewFaq } from '../services/faq';
import { DEFAULT_LEARN_DAYS, MAX_LEARN_DAYS, startFaqLearn, type LearnTickResult } from '../services/faqLearn';
import type { MonshiCtx } from '../types';
import { adminGuard, cancelButton, clearWizardStates, commandArgs, safeEdit } from './common';

/** Typed in the edit wizard to keep the suggested text. */
export const KEEP = '.';

const PRICE_WARNING = '⚠️ شامل قیمت است — قیمت‌ها ممکن است قدیمی شوند';
const ALL_DONE = '🎉 همه پیشنهادها بررسی شد. برای تحلیل دوباره: /faq_learn';

function candidateKeyboard(id: number) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('✅ افزودن', `fl_ok:${id}`), Markup.button.callback('✏️ ویرایش', `fl_ed:${id}`)],
    [Markup.button.callback('❌ رد', `fl_no:${id}`), Markup.button.callback('⏭ بعدی', `fl_nx:${id}`)],
  ]);
}

export function candidateText(c: FaqCandidateRow, pending: number): string {
  return (
    `🧠 پیشنهاد FAQ (${pending} مورد در انتظار بررسی)\n\n` +
    `❓ سوال: ${c.question}\n\n` +
    `💬 جواب: ${c.answer}\n\n` +
    `🏷 کلیدواژه‌ها: ${c.keywords || '—'}\n` +
    `📊 تکرار: حدود ${c.frequency} بار` +
    (c.contains_price ? `\n\n${PRICE_WARNING}` : '')
  );
}

/** The next pending suggestion after `afterId` (wrapping), optionally under a header line. */
async function reviewView(app: MonshiApp, afterId = 0, header = ''): Promise<{ text: string; markup?: ReturnType<typeof candidateKeyboard> }> {
  const { row, pending } = await app.db.nextPendingCandidate(afterId);
  const head = header ? header + '\n\n' : '';
  if (!row) return { text: head + ALL_DONE };
  return { text: head + candidateText(row, pending), markup: candidateKeyboard(row.id) };
}

export async function cmdFaqLearn(ctx: MonshiCtx): Promise<void> {
  const args = commandArgs(ctx);
  let days = DEFAULT_LEARN_DAYS;
  if (args.length) {
    const n = normalizeDigits(args[0]);
    if (!/^\d+$/.test(n) || +n < 1 || +n > MAX_LEARN_DAYS) {
      await ctx.reply(`فرمت: /faq_learn یا /faq_learn 60 (تعداد روزهای اخیر، ۱ تا ${MAX_LEARN_DAYS}؛ پیش‌فرض ${DEFAULT_LEARN_DAYS})`);
      return;
    }
    days = +n;
  }
  const r = await startFaqLearn(ctx.app, days);
  if (r.kind === 'no_key') {
    await ctx.reply('❌ کلید Gemini (GEMINI_API_KEY) تنظیم نشده؛ بدون آن تحلیل گفت‌وگوها ممکن نیست.');
    return;
  }
  if (r.kind === 'running') {
    await ctx.reply(
      `⏳ یک تحلیل (${r.job.days} روز اخیر) در حال انجام است — ${r.job.batches} بخش بررسی شده.\n` +
      'وقتی تمام شد پیشنهادها را برایت می‌فرستم.',
    );
    return;
  }
  await ctx.reply(
    `🧠 تحلیل گفت‌وگوهای ${r.days} روز اخیر شروع شد.\n` +
    'چند دقیقه طول می‌کشد؛ وقتی تمام شد پیشنهادها را یکی‌یکی برایت می‌فرستم.\n' +
    'تا خودت تأیید نکنی هیچ چیزی به FAQها اضافه نمی‌شود.',
  );
}

export async function cmdFaqReview(ctx: MonshiCtx): Promise<void> {
  const { row, pending } = await ctx.app.db.nextPendingCandidate(0);
  if (!row) {
    await ctx.reply('هیچ پیشنهادی در انتظار بررسی نیست. برای تحلیل گفت‌وگوها: /faq_learn');
    return;
  }
  await ctx.reply(candidateText(row, pending), candidateKeyboard(row.id));
}

/** pending → approved through the shared FAQ path; null when someone (a double tap) got there first. */
async function approve(app: MonshiApp, id: number, question: string, answer: string, keywords: string): Promise<number | null> {
  if (!(await app.db.claimFaqCandidate(id))) return null;
  let faqId: number;
  try {
    faqId = await saveNewFaq(app, question, answer, keywords);
  } catch (err) {
    // nothing was added: the suggestion can be approved again
    await app.db.releaseFaqCandidate(id).catch(() => {});
    throw err;
  }
  // the FAQ exists now: never release back to pending (a re-tap would add it twice); a failed bookkeeping update
  // leaves the row in «approving», which reads as already reviewed
  await app.db.finishFaqCandidate(id, faqId).catch((err) => console.warn('⚠️ faq-learn: finishFaqCandidate failed:', err?.message ?? err));
  return faqId;
}

const ALREADY_REVIEWED = 'ℹ️ این پیشنهاد قبلاً بررسی شده.';

export const onFaqLearnCallback = adminGuard(async (ctx) => {
  const app = ctx.app;
  await ctx.answerCallbackQuery();
  const [action, idRaw] = (ctx.callbackQuery?.data ?? '').split(':', 2);
  const id = parseInt(idRaw, 10);
  if (!Number.isInteger(id)) return;
  const show = async (header = '', afterId = id) => {
    const v = await reviewView(app, afterId, header);
    return safeEdit(ctx, v.text, v.markup);
  };

  if (action === 'fl_nx') return show();

  const row = await app.db.getFaqCandidate(id);
  if (!row || row.status !== 'pending') return show(ALREADY_REVIEWED);

  if (action === 'fl_ok') {
    const faqId = await approve(app, id, row.question, row.answer, row.keywords || '');
    if (faqId === null) return show(ALREADY_REVIEWED);
    return show(`✅ FAQ #${faqId} افزوده شد و فعال است.${keywordsWarning(row.keywords || '')}`);
  }
  if (action === 'fl_no') {
    await app.db.rejectFaqCandidate(id);
    return show('❌ رد شد.');
  }
  if (action === 'fl_ed') {
    clearWizardStates(ctx.session);
    ctx.session.faq_wizard = {
      step: 'question',
      data: { _candidate_id: id, _suggested: { question: row.question, answer: row.answer, keywords: row.keywords || '' } },
    };
    return safeEdit(
      ctx,
      `✏️ ویرایش پیشنهاد\n\nسوال پیشنهادی:\n${row.question}\n\n۱) سوال را بفرست — یا «${KEEP}» برای همین سوال.`,
      cancelButton(),
    );
  }
});

export function candidateAnswerPrompt(suggested: string): string {
  return `جواب پیشنهادی:\n${suggested}\n\n۲) جواب را بفرست — یا «${KEEP}» برای همین جواب.`;
}

export function candidateKeywordsPrompt(suggested: string): string {
  return (
    `کلیدواژه‌های پیشنهادی: ${suggested || '—'}\n\n` +
    `۳) کلیدواژه‌ها را با ویرگول جدا بفرست — «${KEEP}» برای همین‌ها، «-» برای بدون کلیدواژه.`
  );
}

/** End of the ✏️ wizard: adds the edited suggestion (unless it was reviewed meanwhile) and shows the next one. */
export async function approveEditedCandidate(ctx: MonshiCtx, id: number, question: string, answer: string, keywords: string): Promise<void> {
  const app = ctx.app;
  const row = await app.db.getFaqCandidate(id);
  const faqId = row && row.status === 'pending' ? await approve(app, id, question, answer, keywords) : null;
  const header = faqId === null
    ? ALREADY_REVIEWED
    : `✅ FAQ #${faqId} ذخیره شد و فعال است.${keywordsWarning(keywords)}\n\n❓ ${question}\n💬 ${answer}\n🏷 ${keywords || '—'}`;
  await ctx.reply(header);
  const v = await reviewView(app, id);
  await ctx.reply(v.text, v.markup ?? {});
}

/** Tells the owner (only the owner: the buttons are admin-only) that the /faq_learn job ended. */
export async function announceFaqLearn(app: MonshiApp, result: LearnTickResult): Promise<void> {
  const chatId = app.cfg.adminId;
  if (result.kind === 'stale') {
    await app.api.sendMessage(chatId, '⏱ یادگیری سؤال‌ها متوقف شد (بیش از حد طول کشید)؛ دوباره /faq_learn بزنید.');
    return;
  }
  if (result.kind === 'failed') {
    await app.api.sendMessage(chatId, `❌ تحلیل FAQ متوقف شد: ${result.error}\nدوباره امتحان کن: /faq_learn`);
    return;
  }
  if (!result.added) {
    await app.api.sendMessage(chatId, '🧠 تحلیل گفت‌وگوها تمام شد؛ پیشنهاد تازه‌ای پیدا نشد (یا همه‌شان قبلاً FAQ هستند).');
    return;
  }
  await app.api.sendMessage(chatId, `🧠 تحلیل گفت‌وگوها تمام شد.\n${result.added} پیشنهاد آماده است — هر کدام را تأیید، ویرایش یا رد کن.\nبعداً هم با /faq_review ادامه بده.`);
  const v = await reviewView(app, 0);
  await app.api.sendMessage(chatId, v.text, v.markup ?? {});
}
