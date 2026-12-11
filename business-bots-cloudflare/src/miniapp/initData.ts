/**
 * Eitaa mini app launch data (MINIAPP_PLAN.md): `initData` is a query string signed like Telegram's WebApp data.
 * data_check_string = the decoded `key=value` pairs except `hash`, sorted, joined with "\n";
 * secret = HMAC_SHA256(key "WebAppData", APP_TOKEN); valid when hex(HMAC_SHA256(secret, data_check_string)) == hash.
 * WebCrypto only (runs in the Worker); the compare is constant-time.
 */

export interface EitaaWebAppUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  allows_write_to_pm?: boolean;
}

export type InitDataResult =
  | { ok: true; user: EitaaWebAppUser; authDate: number; startParam: string | null }
  | { ok: false; reason: 'missing' | 'no_hash' | 'bad_hash' | 'expired' | 'future' | 'no_user' };

/** 24 h: enough to browse and buy in one sitting; an older launch must be reopened */
export const INIT_DATA_MAX_AGE_SEC = 24 * 3600;
/** clock skew allowed for an auth_date slightly in the future */
const FUTURE_SKEW_SEC = 300;

const enc = new TextEncoder();

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}

const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

/** constant-time for equal lengths (a length mismatch says nothing secret: every valid hash is 64 hex chars) */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The data_check_string and the received hash of a raw initData string. */
export function dataCheckString(initData: string): { check: string; hash: string | null; fields: Map<string, string> } {
  const params = new URLSearchParams(initData);
  const fields = new Map<string, string>();
  let hash: string | null = null;
  for (const [k, v] of params) {
    if (k === 'hash') hash = v;
    else fields.set(k, v);
  }
  const check = [...fields.keys()].sort().map((k) => k + '=' + fields.get(k)).join('\n');
  return { check, hash, fields };
}

export async function signInitData(fields: Record<string, string>, appToken: string): Promise<string> {
  const check = Object.keys(fields).sort().map((k) => k + '=' + fields[k]).join('\n');
  const secret = await hmac(enc.encode('WebAppData'), appToken);
  return toHex(await hmac(secret, check));
}

/**
 * Checks the signature and freshness of initData. `nowSec` = current unix time. Never throws on bad input.
 */
export async function validateInitData(initData: string | null | undefined, appToken: string, nowSec: number, maxAgeSec = INIT_DATA_MAX_AGE_SEC): Promise<InitDataResult> {
  if (!initData || initData.length > 8192) return { ok: false, reason: 'missing' };
  const { check, hash, fields } = dataCheckString(initData);
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return { ok: false, reason: 'no_hash' };
  const secret = await hmac(enc.encode('WebAppData'), appToken);
  const expected = toHex(await hmac(secret, check));
  if (!safeEqual(expected, hash.toLowerCase())) return { ok: false, reason: 'bad_hash' };
  const authDate = Number(fields.get('auth_date'));
  if (!Number.isFinite(authDate) || nowSec - authDate > maxAgeSec) return { ok: false, reason: 'expired' };
  if (authDate - nowSec > FUTURE_SKEW_SEC) return { ok: false, reason: 'future' };
  let user: EitaaWebAppUser | null = null;
  try {
    const u = JSON.parse(fields.get('user') ?? 'null');
    if (u && (typeof u.id === 'number' || /^\d+$/.test(String(u.id))) && Number(u.id) > 0) user = { ...u, id: Number(u.id) };
  } catch {
    user = null;
  }
  if (!user) return { ok: false, reason: 'no_user' };
  return { ok: true, user, authDate, startParam: fields.get('start_param') ?? null };
}

/** «first last» from initData, trimmed and capped (it is shown to staff and stored as the customer's name). */
export function displayName(u: EitaaWebAppUser): string {
  const name = [u.first_name, u.last_name].filter((s) => typeof s === 'string' && s.trim()).join(' ').replace(/\s+/g, ' ').trim();
  return name.slice(0, 64) || 'کاربر ایتا';
}
