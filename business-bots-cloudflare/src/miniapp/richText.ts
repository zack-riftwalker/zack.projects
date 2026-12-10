/**
 * Telegram-style text + entities (UTF-16 offsets) → a small, safe HTML fragment for the mini app.
 * Everything is escaped; only b/i/u/s/code/pre/blockquote and http(s) links are produced. Newlines stay as "\n"
 * (the page shows the fragment with `white-space: pre-wrap`).
 */

interface Ent { type: string; offset: number; length: number; url?: string }
interface Span { start: number; end: number; open: string; close: string }

const SIMPLE: Record<string, string> = {
  bold: 'b', italic: 'i', underline: 'u', strikethrough: 's', code: 'code', pre: 'pre',
  blockquote: 'blockquote', expandable_blockquote: 'blockquote',
};

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** an absolute http(s) URL, normalized; anything else (javascript:, data:, relative, malformed) → null */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let s = raw.trim();
  if (/^www\./i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function toSpan(e: Ent, text: string): Span | null {
  if (!e || typeof e.type !== 'string') return null;
  const start = Math.max(0, Math.floor(Number(e.offset)));
  const end = Math.min(text.length, start + Math.floor(Number(e.length)));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const tag = SIMPLE[e.type];
  if (tag) return { start, end, open: '<' + tag + '>', close: '</' + tag + '>' };
  const href = e.type === 'text_link' ? safeHttpUrl(e.url) : e.type === 'url' ? safeHttpUrl(text.slice(start, end)) : null;
  if (!href) return null;
  return { start, end, open: '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer nofollow">', close: '</a>' };
}

export function entitiesToHtml(text: string | null | undefined, entities: unknown): string {
  const t = typeof text === 'string' ? text : '';
  if (!t) return '';
  const spans = (Array.isArray(entities) ? entities : [])
    .map((e) => toSpan(e as Ent, t))
    .filter((s): s is Span => !!s)
    // outer first: earlier start, then longer
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const cuts = [...new Set([0, t.length, ...spans.flatMap((s) => [s.start, s.end])])].sort((a, b) => a - b);
  const stack: Span[] = [];
  let out = '';
  for (let i = 0; i < cuts.length - 1; i++) {
    const at = cuts[i];
    // close what ends here; spans opened later that are still running are closed and reopened (keeps the HTML nested)
    const firstDone = stack.findIndex((s) => s.end <= at);
    if (firstDone >= 0) {
      const reopen = stack.slice(firstDone).filter((s) => s.end > at);
      for (let j = stack.length - 1; j >= firstDone; j--) out += stack[j].close;
      stack.length = firstDone;
      for (const s of reopen) { out += s.open; stack.push(s); }
    }
    for (const s of spans) if (s.start === at) { out += s.open; stack.push(s); }
    out += escapeHtml(t.slice(at, cuts[i + 1]));
  }
  for (let j = stack.length - 1; j >= 0; j--) out += stack[j].close;
  // a quote/code block is already its own line: the newline next to it would show as an empty line
  return out.replace(/\n(<(?:blockquote|pre)>)/g, '$1').replace(/(<\/(?:blockquote|pre)>)\n/g, '$1');
}
