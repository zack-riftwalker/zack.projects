import { type Env, parseIdList } from '../env';

export interface MonshiConfig {
  token: string;
  adminId: number;
  notifyIds: number[];
  allNotifyIds: number[];
  geminiKey: string | null;
  /** every distinct, non-empty Gemini key in order (GEMINI_API_KEY, _2, _3): the next one is tried on HTTP 429 */
  geminiKeys: string[];
}

/** Returns null (bot disabled) unless a token and a valid admin user id are configured. */
export function monshiConfig(env: Env): MonshiConfig | null {
  const adminId = Number(env.MONSHI_ADMIN_USER_ID);
  if (!env.MONSHI_BOT_TOKEN || !Number.isInteger(adminId) || adminId <= 0) return null;
  const notifyIds = parseIdList(env.MONSHI_NOTIFY_USER_IDS);
  return {
    token: env.MONSHI_BOT_TOKEN, adminId, notifyIds,
    allNotifyIds: [adminId, ...notifyIds.filter((i) => i !== adminId)],
    geminiKey: env.GEMINI_API_KEY || null,
    geminiKeys: [...new Set([env.GEMINI_API_KEY, env.GEMINI_API_KEY_2, env.GEMINI_API_KEY_3].filter((k): k is string => !!k))],
  };
}
