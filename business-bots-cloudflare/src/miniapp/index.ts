/**
 * Routes of the Eitaa mini app under /miniapp (MINIAPP_PLAN.md §1): the JSON API and the static page from
 * Workers static assets (binding ASSETS, directory ./miniapp/public). Eitaa forbids redirects on the app URL, so
 * /miniapp and /miniapp/ both serve index.html directly.
 */
import type { Deps } from '../apps';
import type { Env } from '../env';
import { API_PREFIX, handleApi } from './api';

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

function cacheControlFor(path: string): string {
  if (path === '/index.html') return 'no-cache';
  if (/^\/(fonts|brand)\//.test(path)) return 'public, max-age=2592000';
  return 'public, max-age=300';
}

async function serveAsset(req: Request, env: Env, path: string): Promise<Response> {
  if (!env.ASSETS || path.includes('..') || path.includes('//') || path.includes('\\')) return new Response('not found', { status: 404 });
  const url = new URL(req.url);
  url.pathname = path;
  url.search = '';
  const res = await env.ASSETS.fetch(new Request(url.toString(), { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: req.headers }));
  // a 3xx from the asset layer must never reach Eitaa (it refuses redirects): treat it as missing
  if (res.status >= 300 && res.status < 400 && res.status !== 304) return new Response('not found', { status: 404 });
  if (!res.ok && res.status !== 304) return new Response('not found', { status: 404 });
  const out = new Response(res.body, res);
  out.headers.set('Cache-Control', cacheControlFor(path));
  out.headers.set('X-Content-Type-Options', 'nosniff');
  if (path === '/index.html') {
    out.headers.set('Content-Type', 'text/html; charset=utf-8');
    out.headers.set('Content-Security-Policy', CSP);
    out.headers.set('Referrer-Policy', 'no-referrer');
  }
  return out;
}

export async function handleMiniApp(req: Request, env: Env, ctx: ExecutionContext, deps: Deps): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname.startsWith(API_PREFIX)) return handleApi(req, env, ctx, deps);
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  const rest = url.pathname.slice(MINIAPP_PATH.length);
  if (rest === '' || rest === '/' || rest === '/index.html') return serveAsset(req, env, '/index.html');
  return serveAsset(req, env, rest);
}
