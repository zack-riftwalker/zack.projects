export interface Env {
  STORE_DB: D1Database;
  MONSHI_DB: D1Database;
  STORE_BOT_TOKEN?: string;
  MONSHI_BOT_TOKEN?: string;
  STORE_ADMIN_IDS?: string;
  MONSHI_ADMIN_USER_ID?: string;
  MONSHI_NOTIFY_USER_IDS?: string;
  GEMINI_API_KEY?: string;
  /** optional second Gemini key, tried once when the first gets HTTP 429 */
  GEMINI_API_KEY_2?: string;
  /** optional third Gemini key, tried after the first two when they get HTTP 429 */
  GEMINI_API_KEY_3?: string;
  WEBHOOK_SECRET?: string;
  /** optional secret: enables POST /monshi/ask_test (owner-only assistant test endpoint); unset → the route is 404 */
  ASK_TEST_TOKEN?: string;
  /** polls Eitaa every few seconds (EITAA_FAST_POLL); absent → the every-minute cron polls */
  EITAA_POLLER?: DurableObjectNamespace;
  /** Eitaa mini app (MINIAPP_PLAN.md): the app token eitaayar gives the registered app; absent → in-app ordering is off */
  EITAA_APP_TOKEN?: string;
  /** optional: the support account's Eitaa username (without @); otherwise read from the logged-in Eitaa account */
  EITAA_SUPPORT_USERNAME?: string;
}

export function parseIdList(raw: string | undefined): number[] {
  return [...new Set(
    (raw || '').split(',').map((s) => Number(s.trim())).filter((id) => Number.isInteger(id) && id > 0),
  )];
}
