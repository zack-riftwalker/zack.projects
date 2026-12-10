/**
 * Best-effort fixed-window counters for the mini app's per-IP limits: an in-isolate Map, backed by the Cache API
 * (per data center) when the runtime has it. Not exact under heavy concurrency — the durable per-user receipt limit
 * is counted from MONSHI_DB instead (see receipt in api.ts).
 */

const memory = new Map<string, { n: number; exp: number }>();
const CACHE_HOST = 'https://miniapp-rate.invalid/';

function edgeCache(): Cache | null {
  const c = (globalThis as any).caches?.default;
  return c && typeof c.match === 'function' ? (c as Cache) : null;
}

/** true = allowed (and counted); false = the limit for this window is reached */
export async function hitLimit(key: string, limit: number, windowSec: number, nowMs: number): Promise<boolean> {
  const bucket = Math.floor(nowMs / 1000 / windowSec);
  const k = key + ':' + bucket;
  const exp = (bucket + 1) * windowSec * 1000;
  let n = memory.get(k)?.n ?? 0;
  const cache = edgeCache();
  const url = CACHE_HOST + encodeURIComponent(k);
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) n = Math.max(n, Number(await hit.text()) || 0);
    } catch { /* the limiter must never break the request */ }
  }
  if (n >= limit) return false;
  n += 1;
  memory.set(k, { n, exp });
  if (memory.size > 5000) for (const [key2, v] of memory) if (v.exp <= nowMs) memory.delete(key2);
  if (cache) {
    try {
      const ttl = Math.max(1, Math.ceil((exp - nowMs) / 1000));
      await cache.put(url, new Response(String(n), { headers: { 'Cache-Control': 'max-age=' + ttl } }));
    } catch { /* ignore */ }
  }
  return true;
}

/** tests only */
export function resetRateLimits(): void {
  memory.clear();
}
