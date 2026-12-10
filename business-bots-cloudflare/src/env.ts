export interface Env {
  STORE_DB: D1Database;
  MONSHI_DB: D1Database;
  STORE_BOT_TOKEN?: string;
  MONSHI_BOT_TOKEN?: string;
  STORE_ADMIN_IDS?: string;
  MONSHI_ADMIN_USER_ID?: string;
  MONSHI_NOTIFY_USER_IDS?: string;
  GEMINI_API_KEY?: string;
  WEBHOOK_SECRET?: string;
  /** polls Eitaa every few seconds (EITAA_FAST_POLL); absent → the every-minute cron polls */
  EITAA_POLLER?: DurableObjectNamespace;
  /** Eitaa mini app (MINIAPP_PLAN.md): the app token eitaayar gives the registered app; absent → in-app ordering is off */
  EITAA_APP_TOKEN?: string;
  /** optional: the support account's Eitaa username (without @); otherwise read from the logged-in Eitaa account */
  EITAA_SUPPORT_USERNAME?: string;
  /** static files of the mini app (wrangler.toml [assets]) */
  ASSETS?: Fetcher;
}

export function parseIdList(raw: string | undefined): number[] {
  return [...new Set(
    (raw || '').split(',').map((s) => Number(s.trim())).filter((id) => Number.isInteger(id) && id > 0),
  )];
}
