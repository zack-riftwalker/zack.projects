import type { InlineKeyboardButton } from 'grammy/types';

/** Telegram button colors: blue / green / red. No style = default. */
export type ButtonStyle = 'primary' | 'success' | 'danger';

export type InlineButton = InlineKeyboardButton;

export interface InlineKb { reply_markup: { inline_keyboard: InlineButton[][] } }
export interface ReplyKb { reply_markup: { keyboard: { text: string }[][]; resize_keyboard: boolean; is_persistent?: boolean } }

/** A full-width phone row ≈ 32 visible chars; per-button budget for n buttons = floor(32/n) − 2 (n=2→14, 3→8, 4→6). */
export const ROW_WIDTH = 32;
export const buttonBudget = (n: number): number => Math.floor(ROW_WIDTH / n) - 2;

const ZERO_WIDTH = /^[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFE0E\uFE0F\uFEFF\u0300-\u036F\u064B-\u065F\u0670]+$/;
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
type Seg = { segment(s: string): Iterable<{ segment: string }> };
let segmenter: Seg | null | undefined;

/** Visible width of a button label: user-perceived chars, emoji = 2, zero-width marks = 0. */
export function visibleLength(text: string): number {
  if (segmenter === undefined) {
    const Ctor = (Intl as unknown as { Segmenter?: new (l?: string, o?: object) => Seg }).Segmenter;
    segmenter = Ctor ? new Ctor(undefined, { granularity: 'grapheme' }) : null;
  }
  const parts: string[] = segmenter ? Array.from(segmenter.segment(text), (x) => x.segment) : Array.from(text);
  let w = 0;
  for (const g of parts) {
    if (ZERO_WIDTH.test(g)) continue;
    w += EMOJI.test(g) ? 2 : 1;
  }
  return w;
}

const fits = (row: InlineButton[]): boolean => {
  const b = buttonBudget(row.length);
  return row.every((btn) => visibleLength(btn.text) <= b);
};

/**
 * Re-layout rows so every button fits its width budget. Rows that already fit are returned as-is;
 * otherwise the row is split (order kept, never merged/dropped), preferring the widest chunk that fits.
 */
export function fitRows(rows: InlineButton[][]): InlineButton[][] {
  const out: InlineButton[][] = [];
  for (const row of rows) {
    if (row.length < 2 || fits(row)) { out.push(row); continue; }
    let i = 0;
    while (i < row.length) {
      const rest = row.length - i;
      let size = 1;
      for (let n = Math.min(rest, row.length - 1); n >= 2; n--) {
        if (row.slice(i, i + n).every((b) => visibleLength(b.text) <= buttonBudget(n))) { size = n; break; }
      }
      out.push(row.slice(i, i + size));
      i += size;
    }
  }
  return out;
}

export const Markup = {
  inlineKeyboard(rows: InlineButton[][]): InlineKb {
    return { reply_markup: { inline_keyboard: fitRows(rows) } };
  },
  keyboard(rows: string[][]) {
    const kb: ReplyKb = {
      reply_markup: { keyboard: rows.map((r) => r.map((text) => ({ text }))), resize_keyboard: false },
    };
    return {
      ...kb,
      resize(): ReplyKb {
        return { reply_markup: { ...kb.reply_markup, resize_keyboard: true } };
      },
    };
  },
  button: {
    callback(text: string, data: string, style?: ButtonStyle): InlineKeyboardButton.CallbackButton {
      return style ? { text, callback_data: data, style } : { text, callback_data: data };
    },
    url(text: string, url: string, style?: ButtonStyle): InlineKeyboardButton.UrlButton {
      return style ? { text, url, style } : { text, url };
    },
  },
};
