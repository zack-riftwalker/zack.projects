/**
 * POST /monshi/ask_test — owner-only HTTP twin of the /ask_test command, for testing the assistant with real Gemini and
 * real store data from outside Telegram. Off unless the optional secret ASK_TEST_TOKEN is set (404 otherwise). Runs
 * runAssistant without counting against the caps and sends nothing to Telegram/Eitaa; writes nothing.
 */
import { createApps, type Deps } from '../apps';
import type { Env } from '../env';
import { runAssistant } from './services/assistant';

export const MAX_Q = 500;
export const MIN_TOKEN_CHARS = 24;
const MAX_RESULT_CHARS = 1500;

/** Constant-time string comparison (both sides hashed to a fixed length first). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))));
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

const clip = (result: unknown): unknown => {
  const s = JSON.stringify(result) ?? '';
  return s.length > MAX_RESULT_CHARS ? s.slice(0, MAX_RESULT_CHARS) + '…' : result;
};

export async function handleAskTest(req: Request, env: Env, deps: Deps): Promise<Response> {
  // a short token is no token: the route stays off (404) until a long random secret is set
  if (!env.ASK_TEST_TOKEN || env.ASK_TEST_TOKEN.length < MIN_TOKEN_CHARS) return new Response('not found', { status: 404 });
  if (!(await safeEqual(req.headers.get('x-ask-test-token') ?? '', env.ASK_TEST_TOKEN))) return new Response('unauthorized', { status: 401 });
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid JSON' }, 400);
  }
  const q = body?.q;
  if (typeof q !== 'string' || !q.trim() || q.length > MAX_Q) return json({ error: `q must be a non-empty string of at most ${MAX_Q} characters` }, 400);
  const chatId = Number.isInteger(body?.chat_id) ? body.chat_id : 0;
  const monshi = createApps(env, deps).monshi;
  if (!monshi) return json({ error: 'monshi is not configured' }, 503);
  if (!monshi.cfg.geminiKey) return json({ error: 'GEMINI_API_KEY is not set' }, 503);
  console.log('🧪 [Assistant] ask_test over HTTP, chat_id=' + chatId);
  const r = await runAssistant(monshi, q, chatId); // count: false → no cap counters, no writes
  return json({
    action: r.action, text: r.text, topic: r.topic, why: r.why, verdict: r.verdict, draft: r.draft,
    tools: r.tools.map((t) => ({ name: t.name, args: t.args, result: clip(t.result) })),
  });
}
