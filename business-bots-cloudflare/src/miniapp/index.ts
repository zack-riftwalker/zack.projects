/**
 * Routes of the Eitaa mini app under /miniapp (MINIAPP_PLAN.md §1): the JSON API and the static page. The files of
 * miniapp/public are bundled into the Worker (assets.generated.ts, built by `npm run build:miniapp`), so no Workers
 * static-assets upload is needed. Eitaa forbids redirects on the app URL, so /miniapp and /miniapp/ both serve
 * index.html directly.
 */
import type { Deps } from '../apps';
import type { Env } from '../env';
import { API_PREFIX, handleApi } from './api';
import { MINIAPP_ASSETS, type MiniAppAsset } from './assets.generated';

export const MINIAPP_PATH = '/miniapp';

/** The page may load scripts only from itself and the Eitaa SDK host. */
export const CSP = [
  "default-src 'self'",
  "script-src 'self' https://developer.eitaa.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self' https://*.eitaa.com https://*.eitaa.ir",
  "frame-src https://*.eitaa.com https://*.eitaa.ir",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export const isMiniAppPath = (pathname: string): boolean => pathname === MINIAPP_PATH || pathname.startsWith(MINIAPP_PATH + '/');

const decoded = new Map<string, Uint8Array>();

/** A bundled file (decoded once per isolate); null = not part of the mini app. */
function assetBody(path: string): { asset: MiniAppAsset; body: Uint8Array | string } | null {
  const asset = Object.prototype.hasOwnProperty.call(MINIAPP_ASSETS, path) ? MINIAPP_ASSETS[path] : undefined;
  if (!asset) return null;
  if (!asset.b64) return { asset, body: asset.body };
  let bytes = decoded.get(path);
  if (!bytes) {
    bytes = Uint8Array.from(atob(asset.body), (c) => c.charCodeAt(0));
    decoded.set(path, bytes);
  }
  return { asset, body: bytes };
}

function serveAsset(req: Request, path: string): Response {
  const found = assetBody(path);
  if (!found) return new Response('not found', { status: 404 });
  const { asset, body } = found;
  const headers = new Headers({ 'Content-Type': asset.type, 'Cache-Control': asset.cache, ETag: asset.etag, 'X-Content-Type-Options': 'nosniff' });
  if (path === '/index.html') {
    headers.set('Content-Security-Policy', CSP);
    headers.set('Referrer-Policy', 'no-referrer');
  }
  const inm = req.headers.get('If-None-Match');
  if (inm && inm.split(',').some((t) => t.trim().replace(/^W\//, '') === asset.etag)) return new Response(null, { status: 304, headers });
  return new Response(req.method === 'HEAD' ? null : body, { status: 200, headers });
}

export async function handleMiniApp(req: Request, env: Env, ctx: ExecutionContext, deps: Deps): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname.startsWith(API_PREFIX)) return handleApi(req, env, ctx, deps);
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  const rest = url.pathname.slice(MINIAPP_PATH.length);
  if (rest === '' || rest === '/' || rest === '/index.html') return serveAsset(req, '/index.html');
  return serveAsset(req, rest);
}
