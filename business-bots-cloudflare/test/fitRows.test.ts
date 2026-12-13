import { describe, it, expect } from 'vitest';
import { fitRows, visibleLength, Markup } from '../src/lib/markup';

const b = (text: string, i = 0) => ({ text, callback_data: 'd' + i });
describe('fitRows', () => {
  it('keeps fitting rows identical', () => {
    const rows = [[b('◀️'), b('۱/۵'), b('▶️')], [b('✅ بله'), b('❌ خیر')], [b('1'), b('2'), b('3'), b('4')]];
    expect(fitRows(rows)).toEqual(rows);
  });
  it('splits a long pair into singles', () => {
    const rows = [[b('یک متن بسیار بسیار طولانی برای دکمه'), b('کوتاه')]];
    expect(fitRows(rows)).toEqual([[rows[0][0]], [rows[0][1]]]);
  });
  it('splits 3 with one long sensibly, keeping order and fields', () => {
    const a = b('کوتاه', 1), l = b('متن خیلی طولانی دکمه', 2), c = b('هم', 3);
    const out = fitRows([[a, l, c]]);
    expect(out.flat()).toEqual([a, l, c]);
    expect(out[0]).toEqual([a]);
    expect(out[1]).toEqual([l]);
  });
  it('3 buttons where a pair fits → 2+1', () => {
    const x = b('abcdefghijkl', 1), y = b('abcdefghijkl', 2), z = b('abcdefghijklmnopqrstuv', 3);
    expect(fitRows([[x, y, z]])).toEqual([[x, y], [z]]);
  });
  it('zero-width chars and emoji', () => {
    expect(visibleLength('a‌b‏')).toBe(2);
    expect(visibleLength('✅')).toBe(2);
    const zw = b('ab' + '‌'.repeat(20));
    expect(fitRows([[zw, b('cd')]])).toEqual([[zw, b('cd')]]);
    expect(fitRows([[b('🛍'.repeat(8)), b('x')]]).length).toBe(2);
  });
  it('Markup.inlineKeyboard applies it', () => {
    expect(Markup.inlineKeyboard([[b('x'.repeat(20)), b('y')]]).reply_markup.inline_keyboard.length).toBe(2);
  });
});
