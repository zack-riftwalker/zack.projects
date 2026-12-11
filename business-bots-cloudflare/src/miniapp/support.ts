/**
 * The Eitaa username of the support account (the account monshi logs into), for the mini app's «chat with support»
 * button. Order: EITAA_SUPPORT_USERNAME, else a copy cached in monshi app_state, refreshed in the background from
 * Eitaa (users.getFullUser inputUserSelf). Unknown → null and the button is hidden.
 */
import type { Apps, MonshiApp } from '../apps';
import { call } from '../monshi/eitaa/client';
import { loadSession } from '../monshi/eitaa/session';

export const SUPPORT_STATE_KEY = 'miniapp_support_username';
/** a known name is re-read weekly; a failed or empty look-up is retried after 6 h */
const REFRESH_KNOWN_MS = 7 * 24 * 3600 * 1000;
const RETRY_UNKNOWN_MS = 6 * 3600 * 1000;

export const cleanUsername = (raw: string | null | undefined): string | null => {
  const u = String(raw ?? '').trim().replace(/^@/, '').replace(/^https?:\/\/(www\.)?eitaa\.com\//i, '');
  return /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(u) ? u : null;
};

interface Cached { u: string | null; at: number }

/** `defer` runs the refresh after the response (ctx.waitUntil); never throws */
export async function supportUsername(apps: Apps, defer: (p: Promise<unknown>) => void): Promise<string | null> {
  const fromEnv = cleanUsername(apps.env.EITAA_SUPPORT_USERNAME);
  if (fromEnv) return fromEnv;
  const monshi = apps.monshi;
  if (!monshi) return null;
  let cached: Cached | null = null;
  try {
    const raw = await monshi.ctx.getState(SUPPORT_STATE_KEY);
    cached = raw ? (JSON.parse(raw) as Cached) : null;
  } catch (err: any) {
    console.warn('⚠️ [MiniApp] support username state unreadable:', err?.message ?? err);
  }
  const age = apps.now().getTime() - (cached?.at ?? 0);
  if (!cached || age > (cached.u ? REFRESH_KNOWN_MS : RETRY_UNKNOWN_MS)) defer(refreshSupportUsername(monshi).catch(() => null));
  return cleanUsername(cached?.u);
}

/** Reads the logged-in account's username from Eitaa and stores it (also when there is none, so the retry waits). */
export async function refreshSupportUsername(monshi: MonshiApp): Promise<string | null> {
  const at = monshi.apps.now().getTime();
  let u: string | null = null;
  try {
    const s = await loadSession(monshi);
    if (s) {
      // getFullUser, not getUsers: the generic TL decoder can't type a bare Vector<User> reply
      const r = await call(monshi, s, 'users.getFullUser', { id: { _: 'inputUserSelf' } });
      const me = r?.user ?? r?.users?.find((x: any) => String(x?.id) === String(s.me.id)) ?? r?.users?.[0];
      u = cleanUsername(me?.username);
    }
  } catch (err: any) {
    console.warn('⚠️ [MiniApp] support username look-up failed:', err?.message ?? err);
  }
  try {
    await monshi.ctx.setState(SUPPORT_STATE_KEY, JSON.stringify({ u, at } satisfies Cached));
  } catch (err: any) {
    console.warn('⚠️ [MiniApp] support username not saved:', err?.message ?? err);
  }
  return u;
}
