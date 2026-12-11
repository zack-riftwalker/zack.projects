/**
 * /faq_learn — suggests FAQs from the owner's real chats; nothing reaches `faqs` without an owner tap.
 *
 * A resumable job driven by the every-minute cron, one bounded step per tick:
 *   extract: read one page of text messages (customer + owner, never the bot) ordered by (chat, id), turn them
 *            into customer-question → owner-answer exchanges, redact personal data, one Gemini call → «raw» rows
 *   merge:   one Gemini call over every raw row (merge duplicates, drop existing FAQs), then a local dedupe,
 *            cap, and the result is stored as «pending» candidates for review.
 * The job state is a small JSON in app_state; intermediate suggestions live in faq_candidates (status raw),
 * written in the same D1 transaction as the state, so a retried tick never duplicates them.
 * `messages` is only ever read.
 */
import type { MonshiApp } from '../../apps';
import { getAppState } from '../../lib/appstate';
import { utcIsoNow } from '../../lib/time';
import type { FaqCandidateRow, LearnMessageRow } from '../db';
import { normalizeDigits, normalizeText } from '../normalize';
import { activeGenerationModel, FALLBACK_GENERATION_MODEL, generateJsonText } from './gemini';

export const LEARN_STATE_KEY = 'faq_learn_job';
export const DEFAULT_LEARN_DAYS = 30;
export const MAX_LEARN_DAYS = 90;
export const MAX_CANDIDATES = 40;
/** Transcript characters per extraction request (one Gemini call per cron tick). */
export const MAX_BATCH_CHARS = 60_000;
export const ROW_PAGE = 1000;
export const MAX_MESSAGE_CHARS = 400;
const MAX_RAW_ROWS = 600;
const MERGE_INPUT_CHARS = 120_000;
export const LEARN_TIMEOUT_MS = 45_000;
const LEASE_MS = 3 * 60_000;
/** A job that has been «running» this long is considered dead; /faq_learn may start a new one. */
const STALE_JOB_MS = 6 * 3600_000;
export const MAX_FAILURES = 3;
/** Budget one tick may need (state, claim, messages, Gemini, write batch, announcement). */
export const MIN_TICK_BUDGET = 15;
const QUESTION_GAP_MS = 6 * 3600_000; // customer messages further apart start a new question
const ANSWER_WINDOW_MS = 24 * 3600_000; // an owner reply later than this after the question is not its answer
const MIN_CURSOR = { chat: Number.MIN_SAFE_INTEGER, id: 0 };

export interface Candidate {
  question: string;
  answer: string;
  keywords: string[];
  frequency: number;
  contains_price: boolean;
}

export interface LearnJob {
  status: 'running' | 'done' | 'failed';
  phase: 'extract' | 'merge';
  days: number;
  since: string;
  started_at: number;
  cursor: { chat: number; id: number };
  batches: number;
  failures: number;
  rev: string;
  lease_until: number;
  added?: number;
  error?: string;
}

export type LearnTickResult = { kind: 'done'; added: number } | { kind: 'failed'; error: string } | { kind: 'stale' };

// ── redaction ────────────────────────────────────────────────────────────────
/** Removes personal / payment / account data before anything is sent to Gemini (and from Gemini's output). */
export function redact(text: string): string {
  let t = normalizeDigits(text);
  // invisible joiners / no-break spaces between digits (e.g. «۰۹۱۲‌۳۴۵‌۶۷۸۹») count as a space
  t = t.replace(/(?<=\d)[\u200b-\u200f\u00a0\u202f\u2009]+(?=\d)/g, ' ');
  t = t.replace(/(?:https?:\/\/|www\.|tg:\/\/)\S+/gi, '[لینک]');
  t = t.replace(/(?<![\w.])(?:t\.me|telegram\.me|eitaa\.com|ble\.ir|rubika\.ir)\/\S+/gi, '[لینک]');
  t = t.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[ایمیل]');
  t = t.replace(/(?<![A-Za-z0-9])IR[\s-]?\d{2}(?:[\s-]?\d){22}(?!\d)/gi, '[شبا]');
  t = t.replace(/(?<!\d)\d{2}(?:[\s_-]{0,3}\d){22}(?!\d)/g, '[شبا]'); // 24 digits however grouped (before the card rule)
  t = t.replace(/(?<!\d)\d{4}(?:[\s_-]{0,3}\d{4}){3}(?!\d)/g, '[کارت]');
  t = t.replace(/(?<![\d+])(?:\+98|0098|0)?9\d{2}[\s-]?\d{3}[\s-]?\d{4}(?!\d)/g, '[شماره]');
  t = t.replace(/(?<![\w@])@[A-Za-z][A-Za-z0-9_]{3,}/g, '[یوزرنیم]');
  t = t.replace(/((?:password|pass|رمز\s*عبور|رمز|پسورد|کد\s*(?:ورود|تایید|تأیید))\s*[:：=]\s*)\S+/gi, '$1[حذف]');
  // no colon: only a token that looks like a credential (has a Latin letter or a digit), so «رمز رو فراموش کردم» stays
  t = t.replace(/((?:password|pass|رمز\s*عبور|رمز|پسورد|کد\s*(?:ورود|تایید|تأیید))(?:ش|م|ت|تون|مون)?\s+)(?=[^\s\[]*[A-Za-z0-9])[^\s\[]+/gi, '$1[حذف]');
  // any 10+ digit number however it is grouped (phones as 0912 345 67 89 / 021-88776655, IBAN without «IR», national id)
  t = t.replace(/(?<![\d[])\+?\d(?:[\s_-]{0,3}\d){9,}(?!\d)/g, '[شماره]');
  t = t.replace(/(?<![A-Za-z0-9_-])(?=[A-Za-z_-]*\d)(?=[0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, '[توکن]');
  return t;
}

// ── conversations → exchanges ────────────────────────────────────────────────
export interface Exchange { question: string[]; answer: string[]; end: number }

const clip = (s: string) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= MAX_MESSAGE_CHARS ? one : one.slice(0, MAX_MESSAGE_CHARS) + '…';
};

/**
 * One chat's rows (oldest first) → customer-question → owner-answer exchanges. Consecutive customer messages form
 * one question (a long silence starts a new one), the owner's following messages its answer. Owner messages with no
 * question before them, and questions the owner never answered, are dropped. `end` = rows consumed (exclusive).
 */
export function buildExchanges(rows: Pick<LearnMessageRow, 'direction' | 'text' | 'received_at'>[]): Exchange[] {
  const out: Exchange[] = [];
  let q: string[] = [];
  let a: string[] = [];
  let lastQAt = 0;
  const flush = (end: number) => {
    if (q.length && a.length) out.push({ question: q, answer: a, end });
    q = [];
    a = [];
  };
  rows.forEach((r, i) => {
    const text = clip(redact(r.text || ''));
    if (!text) return;
    const at = Date.parse(r.received_at) || 0;
    if (r.direction === 'in') {
      if (a.length) flush(i);
      else if (q.length && at - lastQAt > QUESTION_GAP_MS) q = [];
      q.push(text);
      lastQAt = at;
    } else if (r.direction === 'owner') {
      if (!q.length) return;
      if (!a.length && at - lastQAt > ANSWER_WINDOW_MS) { q = []; return; }
      a.push(text);
    }
  });
  flush(rows.length);
  return out;
}

export function formatExchange(e: Exchange): string {
  return e.question.map((t) => 'مشتری: ' + t).join('\n') + '\n' + e.answer.map((t) => 'فروشنده: ' + t).join('\n');
}

/**
 * Packs one page of rows (ordered by chat, id) into a transcript of at most `maxChars`. Whole chats are taken while
 * they fit; a single chat bigger than the limit is cut between exchanges. When the page was full, its last chat
 * may continue on the next page, so it is left for the next batch (unless it is the only one).
 * `used` = rows consumed (the cursor moves to rows[used - 1]).
 */
export function packBatch(rows: LearnMessageRow[], maxChars: number, pageFull: boolean): { text: string; used: number; exchanges: number } {
  const groups: { start: number; end: number }[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (!groups.length || rows[i].chat_id !== rows[i - 1].chat_id) groups.push({ start: i, end: i + 1 });
    else groups[groups.length - 1].end = i + 1;
  }
  if (pageFull && groups.length > 1) groups.pop();

  const parts: string[] = [];
  let size = 0;
  let used = 0;
  let exchanges = 0;
  for (const g of groups) {
    const ex = buildExchanges(rows.slice(g.start, g.end));
    const texts = ex.map(formatExchange);
    const total = texts.reduce((n, s) => n + s.length + 2, 0) + 4;
    if (size + total <= maxChars) {
      if (texts.length) parts.push('###\n' + texts.join('\n\n'));
      size += texts.length ? total : 0;
      exchanges += texts.length;
      used = g.end;
      continue;
    }
    if (size > 0) break; // the next batch starts with this chat
    // a single chat larger than the whole batch: take exchanges while they fit
    const taken: string[] = [];
    let n = 4;
    let end = g.start;
    for (let k = 0; k < texts.length; k++) {
      if (taken.length && n + texts[k].length + 2 > maxChars) break;
      taken.push(texts[k].slice(0, maxChars - 8));
      n += texts[k].length + 2;
      end = g.start + ex[k].end;
    }
    if (!taken.length) end = g.end;
    parts.push('###\n' + taken.join('\n\n'));
    exchanges += taken.length;
    used = end;
    break;
  }
  return { text: parts.join('\n\n'), used, exchanges };
}

// ── Gemini prompts / parsing ─────────────────────────────────────────────────
const RULES = `- question: یک جمله‌ی کوتاه و عمومی، به همان زبان محاوره‌ای مشتری‌ها.
- answer: با لحن و سبک خود فروشنده (همان محاوره، همان صمیمیت)، ولی عمومی و قابل‌ارسال برای هر مشتری.
- در answer هیچ اطلاعات مخصوص یک مشتری نیاور: نه اسم، نه شماره سفارش، نه شماره کارت یا شبا، نه تلفن، نه لینک، نه ایمیل، نه رمز یا مشخصات اکانت. برچسب‌هایی مثل [شماره] یا [لینک] را هم در جواب نگذار.
- قیمت‌ها زود قدیمی می‌شوند: تا جای ممکن عدد قیمت ننویس و به جایش بنویس «برای قیمت روز کلمه «قیمت» را بفرستید». اگر جواب باز هم به قیمت یا مبلغ اشاره دارد، contains_price را true بگذار.
- keywords: ۲ تا ۶ کلیدواژه‌ی کوتاه که مشتری‌ها واقعاً می‌نویسند؛ حداقل یکی اختصاصی باشد (مثل اسم محصول یا سرویس)، نه فقط «قیمت» یا «سلام».
- چیزی از خودت نساز؛ فقط از جواب‌هایی که فروشنده واقعاً داده استفاده کن.`;

export const EXTRACT_PROMPT = `تو به صاحب یک فروشگاه آنلاین کمک می‌کنی از گفت‌وگوهای واقعی‌اش «سوالات متداول» (FAQ) دربیاورد.
در ورودی، هر گفت‌وگو با ### جدا شده؛ «مشتری» پیام مشتری و «فروشنده» جواب خود صاحب فروشگاه است. اطلاعات شخصی قبلاً با برچسب‌هایی مثل [شماره] حذف شده.
سوال‌هایی را پیدا کن که چند مشتری (یا بارها) پرسیده‌اند و فروشنده برایشان جواب روشن و قابل‌استفاده‌ی دوباره داده است.
سلام و احوال‌پرسی، تشکر، پیگیری یک سفارش مشخص، ارسال رسید، مشکل یک اکانت مشخص و هر چیزی که جواب عمومی ندارد را نیاور.
${RULES}
- frequency: تقریباً چند بار این سوال در همین گفت‌وگوها پرسیده شده.
فقط JSON مطابق Schema برگردان.`;

export const MERGE_PROMPT = `فهرستی از پیشنهادهای FAQ داری که از چند بخش جداگانه‌ی گفت‌وگوهای یک فروشگاه آنلاین استخراج شده‌اند.
- پیشنهادهای تکراری یا هم‌معنی را در یکی ادغام کن، frequency آن‌ها را جمع بزن و کامل‌ترین جواب را با لحن فروشنده نگه دار.
- هر پیشنهادی که همان سوال یکی از «FAQهای موجود» است را کنار بگذار.
${RULES}
- حداکثر ${MAX_CANDIDATES} مورد، مرتب بر اساس frequency (بیشترین اول).
فقط JSON مطابق Schema برگردان.`;

export const CANDIDATES_SCHEMA = {
  type: 'object',
  properties: {
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          answer: { type: 'string' },
          keywords: { type: 'array', items: { type: 'string' } },
          frequency: { type: 'integer' },
          contains_price: { type: 'boolean' },
        },
        required: ['question', 'answer', 'keywords', 'frequency', 'contains_price'],
      },
    },
  },
  required: ['candidates'],
};

const PRICE_WORDS = /(تومان|تومن|ریال|میلیون|دلار|\$)/;
/** A number next to a money word (after digit normalisation). */
export function looksLikePrice(text: string): boolean {
  const t = normalizeDigits(text);
  return (PRICE_WORDS.test(t) && /\d/.test(t)) || /\d[\d,٬.]*\s*(?:هزار|تومن|تومان|k\b)/i.test(t);
}

const PLACEHOLDER = /\[(?:لینک|ایمیل|شبا|کارت|شماره|یوزرنیم|حذف|توکن)\]/;

function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const t = redact(v).replace(/[ \t]+/g, ' ').trim();
  return t.length <= max ? t : t.slice(0, max).trim() + '…';
}

/** One item of Gemini's output → a safe candidate, or null when unusable. */
export function sanitizeCandidate(item: any): Candidate | null {
  if (!item || typeof item !== 'object') return null;
  const question = cleanText(item.question, 300);
  const answer = cleanText(item.answer, 1500);
  if (question.length < 3 || answer.length < 2) return null;
  // the model was told to drop customer-specific data; a placeholder left in the answer means it did not
  if (PLACEHOLDER.test(answer)) return null;
  const rawKw: unknown[] = Array.isArray(item.keywords) ? item.keywords : typeof item.keywords === 'string' ? item.keywords.split(/[,،]/) : [];
  const keywords: string[] = [];
  for (const k of rawKw) {
    const kw = cleanText(k, 40).replace(/[,،]/g, ' ').trim();
    if (kw && !PLACEHOLDER.test(kw) && !keywords.some((x) => normalizeText(x) === normalizeText(kw))) keywords.push(kw);
    if (keywords.length >= 8) break;
  }
  const f = Math.round(Number(item.frequency));
  const frequency = Number.isFinite(f) && f >= 1 ? Math.min(f, 100_000) : 1;
  const contains_price = item.contains_price === true || item.contains_price === 'true' || looksLikePrice(answer);
  return { question, answer, keywords, frequency, contains_price };
}

function tryJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return undefined; }
}

/**
 * Gemini's JSON → candidates. Tolerates code fences, surrounding prose, a bare array, and output cut off mid-way
 * (keeps the complete items). Throws only when nothing usable can be recovered.
 */
export function parseCandidates(raw: string): Candidate[] {
  let txt = (raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let obj = tryJson(txt);
  if (obj === undefined) {
    const start = txt.search(/[[{]/);
    if (start > 0) txt = txt.slice(start);
    obj = tryJson(txt);
    // truncated output: cut after the last complete item and close the brackets
    for (let pos = txt.lastIndexOf('}'), tries = 0; obj === undefined && pos > 0 && tries < 200; pos = txt.lastIndexOf('}', pos - 1), tries++) {
      const head = txt.slice(0, pos + 1);
      obj = tryJson(head + ']}') ?? tryJson(head + ']') ?? tryJson(head + '}');
    }
  }
  const list = Array.isArray(obj) ? obj : Array.isArray((obj as any)?.candidates) ? (obj as any).candidates : null;
  if (!list) throw new Error('Gemini output has no candidates array');
  return list.map(sanitizeCandidate).filter((c: Candidate | null): c is Candidate => c !== null);
}

// ── dedupe ───────────────────────────────────────────────────────────────────
export function questionKey(q: string): string {
  return normalizeText(q).toLowerCase().replace(/[؟?!.,،:;«»"'()…\-]+/g, ' ').split(/\s+/).filter(Boolean).join(' ');
}

export function similarQuestions(a: string, b: string): boolean {
  const ka = questionKey(a);
  const kb = questionKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  if (short.length >= 8 && long.includes(short)) return true;
  const ta = new Set(ka.split(' '));
  const tb = new Set(kb.split(' '));
  if (Math.min(ta.size, tb.size) < 2) return false;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / (ta.size + tb.size - inter) >= 0.8;
}

/** Merges near-identical questions (frequencies add up), drops existing ones, sorts by frequency, caps. */
export function dedupeCandidates(cands: Candidate[], existingQuestions: string[], cap = MAX_CANDIDATES): Candidate[] {
  const out: Candidate[] = [];
  for (const c of [...cands].sort((x, y) => y.frequency - x.frequency)) {
    if (existingQuestions.some((q) => similarQuestions(q, c.question))) continue;
    const dup = out.find((o) => similarQuestions(o.question, c.question));
    if (dup) {
      dup.frequency += c.frequency;
      dup.contains_price ||= c.contains_price;
      continue;
    }
    out.push({ ...c, keywords: [...c.keywords] });
  }
  return out.sort((x, y) => y.frequency - x.frequency).slice(0, cap);
}

const toRow = (c: Candidate) => ({ question: c.question, answer: c.answer, keywords: c.keywords.join(', '), frequency: c.frequency, contains_price: c.contains_price });

function fromRow(r: FaqCandidateRow): Candidate {
  return {
    question: r.question, answer: r.answer, keywords: (r.keywords || '').split(',').map((k) => k.trim()).filter(Boolean),
    frequency: r.frequency, contains_price: !!r.contains_price,
  };
}

// ── job ──────────────────────────────────────────────────────────────────────
export async function readLearnJob(app: MonshiApp): Promise<LearnJob | null> {
  const raw = await getAppState(app.raw, LEARN_STATE_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw) as LearnJob; } catch { return null; }
}

export function isJobActive(job: LearnJob | null, nowMs: number): boolean {
  return !!job && job.status === 'running' && nowMs - job.started_at < STALE_JOB_MS;
}

const newRev = (nowMs: number) => nowMs.toString(36) + Math.random().toString(36).slice(2, 8);

export type StartResult = { kind: 'started'; days: number } | { kind: 'running'; job: LearnJob } | { kind: 'no_key' };

export async function startFaqLearn(app: MonshiApp, days: number): Promise<StartResult> {
  if (!app.cfg.geminiKey) return { kind: 'no_key' };
  const now = app.apps.now().getTime();
  const current = await readLearnJob(app);
  if (current && isJobActive(current, now)) return { kind: 'running', job: current };
  await app.db.discardRawFaqCandidates();
  const job: LearnJob = {
    status: 'running', phase: 'extract', days, since: utcIsoNow(new Date(now - days * 86400_000)), started_at: now,
    cursor: { ...MIN_CURSOR }, batches: 0, failures: 0, rev: newRev(now), lease_until: 0,
  };
  await app.db.setAppState(LEARN_STATE_KEY, JSON.stringify(job));
  return { kind: 'started', days };
}

async function saveJob(app: MonshiApp, job: LearnJob): Promise<void> {
  await app.db.setAppState(LEARN_STATE_KEY, JSON.stringify(job));
}

function shortError(err: any): string {
  return String(err?.message ?? err).slice(0, 200);
}

/** Model for this attempt: after a failure retry on the fallback model. */
async function modelFor(app: MonshiApp, job: LearnJob): Promise<string> {
  return job.failures > 0 ? FALLBACK_GENERATION_MODEL : activeGenerationModel(app);
}

async function failJob(app: MonshiApp, job: LearnJob, error: string): Promise<LearnTickResult> {
  job.status = 'failed';
  job.error = error;
  job.lease_until = 0;
  await saveJob(app, job);
  return { kind: 'failed', error };
}

/** A failed Gemini step: retried on later ticks (on the fallback model); the job fails after MAX_FAILURES. */
async function stepFailed(app: MonshiApp, job: LearnJob, err: any): Promise<LearnTickResult | null> {
  job.failures += 1;
  console.warn('⚠️ faq-learn step failed (' + job.failures + '/' + MAX_FAILURES + '):', shortError(err));
  if (job.failures >= MAX_FAILURES) return failJob(app, job, shortError(err));
  job.lease_until = 0;
  await saveJob(app, job);
  return null;
}

async function extractStep(app: MonshiApp, job: LearnJob): Promise<LearnTickResult | null> {
  // pages with no usable exchange are skipped without a Gemini call (bounded per tick)
  for (let page = 0; page < 3; page++) {
    const rows = await app.db.getLearnMessages(job.since, job.cursor.chat, job.cursor.id, ROW_PAGE);
    if (!rows.length) {
      job.phase = 'merge';
      job.failures = 0;
      return mergeStep(app, job);
    }
    const { text, used } = packBatch(rows, MAX_BATCH_CHARS, rows.length === ROW_PAGE);
    const last = rows[Math.max(used, 1) - 1];
    const next = { chat: last.chat_id, id: last.id };
    if (!text.trim()) {
      job.cursor = next;
      if (app.apps.budget.remaining() < MIN_TICK_BUDGET) break;
      continue;
    }
    let found: Candidate[];
    try {
      const out = await generateJsonText(app, await modelFor(app, job), EXTRACT_PROMPT, text, CANDIDATES_SCHEMA, LEARN_TIMEOUT_MS);
      found = parseCandidates(out);
    } catch (err) {
      return stepFailed(app, job, err);
    }
    job.cursor = next;
    job.batches += 1;
    job.failures = 0;
    job.lease_until = 0;
    await app.db.writeFaqCandidatesWithState(found.map(toRow), 'raw', LEARN_STATE_KEY, JSON.stringify(job));
    return null;
  }
  job.lease_until = 0;
  await saveJob(app, job);
  return null;
}

function mergeInput(raw: Candidate[], existing: string[]): string {
  const lines: string[] = [];
  let size = 0;
  for (const c of raw) {
    const line = JSON.stringify(c);
    if (size + line.length > MERGE_INPUT_CHARS) break;
    lines.push(line);
    size += line.length + 1;
  }
  const existingBlock = existing.length ? existing.map((q) => '- ' + q).join('\n') : '(هیچ)';
  return `FAQهای موجود:\n${existingBlock}\n\nپیشنهادها (هر خط یک JSON):\n${lines.join('\n')}`;
}

async function mergeStep(app: MonshiApp, job: LearnJob): Promise<LearnTickResult | null> {
  const raw = (await app.db.getRawFaqCandidates(MAX_RAW_ROWS)).map(fromRow);
  const enabled = (await app.ctx.getEnabledFaqs()).map((f) => f.question);
  let merged = raw;
  if (raw.length > 1) {
    try {
      const out = await generateJsonText(app, await modelFor(app, job), MERGE_PROMPT, mergeInput(raw, enabled), CANDIDATES_SCHEMA, LEARN_TIMEOUT_MS);
      merged = parseCandidates(out);
    } catch (err) {
      // the merge is a refinement: after the last retry fall back to the local dedupe of the raw suggestions
      if (job.failures + 1 < MAX_FAILURES) return stepFailed(app, job, err);
      console.warn('⚠️ faq-learn merge failed; using local dedupe:', shortError(err));
    }
  }
  const existing = [...enabled, ...(await app.db.getReviewedCandidateQuestions())];
  const final = dedupeCandidates(merged, existing);
  job.status = 'done';
  job.added = final.length;
  job.lease_until = 0;
  job.failures = 0;
  await app.db.writeFaqCandidatesWithState(final.map(toRow), 'pending', LEARN_STATE_KEY, JSON.stringify(job), true);
  return { kind: 'done', added: final.length };
}

/**
 * One bounded step of the running job (cron). Returns what to tell the owner when the job finished or failed;
 * null otherwise (nothing to do, another tick holds the lease, or the step will be retried).
 */
export async function runFaqLearnTick(app: MonshiApp): Promise<LearnTickResult | null> {
  if (app.apps.budget.remaining() < MIN_TICK_BUDGET) return null;
  const job = await readLearnJob(app);
  const now = app.apps.now().getTime();
  if (!job || job.status !== 'running' || job.lease_until > now) return null;
  // claim: only one tick may work on the job (a slow Gemini call can outlast the minute)
  const rev = newRev(now);
  // a lease left behind (every finished step clears it) means the previous tick died mid-step (e.g. killed during
  // the Gemini call): that counts as a failure, persisted with the claim so repeated crashes still add up
  const crashed = job.lease_until > 0;
  const failures = job.failures + (crashed ? 1 : 0);
  const claim = JSON.stringify({ rev, lease_until: now + LEASE_MS, failures });
  if (!(await app.db.patchAppStateJson(LEARN_STATE_KEY, '$.rev', job.rev, claim))) return null;
  job.rev = rev;
  job.lease_until = now + LEASE_MS;
  job.failures = failures;
  if (now - job.started_at >= STALE_JOB_MS) {
    await failJob(app, job, 'stale');
    return { kind: 'stale' };
  }
  if (crashed) console.warn('⚠️ faq-learn: previous step did not finish (' + failures + '/' + MAX_FAILURES + ')');
  if (failures >= MAX_FAILURES) return failJob(app, job, 'مرحله‌ی قبلی چند بار نیمه‌کاره ماند');
  if (!app.cfg.geminiKey) return failJob(app, job, 'GEMINI_API_KEY تنظیم نشده');
  return job.phase === 'extract' ? extractStep(app, job) : mergeStep(app, job);
}
