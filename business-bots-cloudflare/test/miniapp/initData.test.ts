import { describe, expect, it } from 'vitest';
import { dataCheckString, displayName, signInitData, validateInitData } from '../../src/miniapp/initData';
import { entitiesToHtml, safeHttpUrl } from '../../src/miniapp/richText';

// the documented test vector (github.com/eitaa/Documentation)
const DOC_TOKEN = '5768337691:AAGDAe6rjxu1cUgxK4BizYi--Utc3J9v5AU';
const DOC_DATA = 'auth_date=1709144340&device_id=5d41402abc4b2a76b9719d911017c592&chat_instance=-3788475317572404878&chat_type=private&user=%7B%22id%22%3A279058397%2C%22first_name%22%3A%22%D9%85%D9%87%D8%AF%DB%8C%22%2C%22last_name%22%3A%22%D9%87%D8%A7%D8%B4%D9%85%DB%8C%22%2C%22language_code%22%3A%22fa%22%2C%22allows_write_to_pm%22%3Atrue%7D&hash=c3bb1efcada7b75eec382110554ab07e57622e982a72cac38ba3e64f51d40bb9';
const DOC_NOW = 1709144340 + 60;

describe('initData validation', () => {
  it('the documentation vector is valid and yields the user', async () => {
    const r = await validateInitData(DOC_DATA, DOC_TOKEN, DOC_NOW);
    expect(r).toMatchObject({ ok: true, authDate: 1709144340, startParam: null, user: { id: 279058397, first_name: 'مهدی', last_name: 'هاشمی' } });
    if (r.ok) expect(displayName(r.user)).toBe('مهدی هاشمی');
  });

  it('data_check_string: sorted, decoded, without hash', () => {
    const { check, hash } = dataCheckString(DOC_DATA);
    expect(hash).toBe('c3bb1efcada7b75eec382110554ab07e57622e982a72cac38ba3e64f51d40bb9');
    expect(check.split('\n').map((l) => l.split('=')[0])).toEqual(['auth_date', 'chat_instance', 'chat_type', 'device_id', 'user']);
    expect(check).toContain('"first_name":"مهدی"');
  });

  it('a tampered field is rejected', async () => {
    const tampered = DOC_DATA.replace('279058397', '279058398');
    expect(await validateInitData(tampered, DOC_TOKEN, DOC_NOW)).toEqual({ ok: false, reason: 'bad_hash' });
    const extra = DOC_DATA + '&start_param=p1';
    expect(await validateInitData(extra, DOC_TOKEN, DOC_NOW)).toEqual({ ok: false, reason: 'bad_hash' });
  });

  it('a wrong token is rejected', async () => {
    expect(await validateInitData(DOC_DATA, DOC_TOKEN + 'x', DOC_NOW)).toEqual({ ok: false, reason: 'bad_hash' });
    expect(await validateInitData(DOC_DATA, 'telegram-bot-token', DOC_NOW)).toEqual({ ok: false, reason: 'bad_hash' });
  });

  it('missing / malformed hash or data is rejected', async () => {
    expect(await validateInitData(DOC_DATA.replace(/&hash=.*/, ''), DOC_TOKEN, DOC_NOW)).toEqual({ ok: false, reason: 'no_hash' });
    expect(await validateInitData(DOC_DATA.replace(/hash=\w+/, 'hash=zz'), DOC_TOKEN, DOC_NOW)).toEqual({ ok: false, reason: 'no_hash' });
    expect(await validateInitData('', DOC_TOKEN, DOC_NOW)).toEqual({ ok: false, reason: 'missing' });
    expect(await validateInitData(null, DOC_TOKEN, DOC_NOW)).toEqual({ ok: false, reason: 'missing' });
    expect(await validateInitData('x'.repeat(9000), DOC_TOKEN, DOC_NOW)).toEqual({ ok: false, reason: 'missing' });
  });

  it('an old auth_date is rejected (24 h), a slightly future one tolerated, a far future one not', async () => {
    expect(await validateInitData(DOC_DATA, DOC_TOKEN, 1709144340 + 24 * 3600 + 1)).toEqual({ ok: false, reason: 'expired' });
    expect((await validateInitData(DOC_DATA, DOC_TOKEN, 1709144340 + 24 * 3600 - 1)).ok).toBe(true);
    expect((await validateInitData(DOC_DATA, DOC_TOKEN, 1709144340 - 100)).ok).toBe(true);
    expect(await validateInitData(DOC_DATA, DOC_TOKEN, 1709144340 - 3600)).toEqual({ ok: false, reason: 'future' });
  });

  it('signed data without a usable user is rejected; start_param is returned', async () => {
    const noUser = { auth_date: String(DOC_NOW) };
    const q1 = new URLSearchParams({ ...noUser, hash: await signInitData(noUser, 'tok') }).toString();
    expect(await validateInitData(q1, 'tok', DOC_NOW)).toEqual({ ok: false, reason: 'no_user' });
    const f = { auth_date: String(DOC_NOW), user: JSON.stringify({ id: 5, first_name: ' A ', last_name: '' }), start_param: 'p12' };
    const q2 = new URLSearchParams({ ...f, hash: await signInitData(f, 'tok') }).toString();
    const r = await validateInitData(q2, 'tok', DOC_NOW);
    expect(r).toMatchObject({ ok: true, startParam: 'p12', user: { id: 5 } });
    if (r.ok) expect(displayName(r.user)).toBe('A');
    expect(displayName({ id: 1 })).toBe('کاربر ایتا');
  });
});

describe('terms → safe HTML', () => {
  it('escapes everything and keeps the allowed formatting', () => {
    const text = '<script>alert(1)</script> bold & "q"';
    const html = entitiesToHtml(text, [{ type: 'bold', offset: 26, length: 4 }]);
    expect(html).toBe('&lt;script&gt;alert(1)&lt;/script&gt; <b>bold</b> &amp; &quot;q&quot;');
    expect(html).not.toContain('<script');
  });

  it('only http(s) links survive; javascript:/data: links become plain text', () => {
    const text = 'a link b link c www.x.ir';
    const html = entitiesToHtml(text, [
      { type: 'text_link', offset: 2, length: 4, url: 'javascript:alert(1)' },
      { type: 'text_link', offset: 9, length: 4, url: 'https://ex.com/a?b="c"' },
      { type: 'url', offset: 16, length: 8 },
      { type: 'text_link', offset: 0, length: 1, url: 'data:text/html,<b>' },
    ]);
    expect(html).not.toMatch(/javascript:|data:/);
    expect(html).toContain('a link b <a href="https://ex.com/a?b=%22c%22" target="_blank" rel="noopener noreferrer nofollow">link</a>');
    expect(html).toContain('<a href="https://www.x.ir/"');
    expect(safeHttpUrl(' JAVASCRIPT:alert(1)')).toBeNull();
    expect(safeHttpUrl('ftp://x')).toBeNull();
  });

  it('nested and overlapping entities give well-nested tags; unknown types and bad offsets are ignored', () => {
    // «abcdef»: bold 0-4, italic 2-6 (overlap) + spoiler + a broken entity
    const html = entitiesToHtml('abcdef', [
      { type: 'bold', offset: 0, length: 4 }, { type: 'italic', offset: 2, length: 4 },
      { type: 'spoiler', offset: 0, length: 6 }, { type: 'bold', offset: 10, length: 3 }, { type: 'underline', offset: 1, length: -3 },
    ]);
    expect(html).toBe('<b>ab<i>cd</i></b><i>ef</i>');
    expect(entitiesToHtml('x', 'not-an-array' as any)).toBe('x');
    expect(entitiesToHtml(null, [])).toBe('');
  });

  it('UTF-16 offsets (emoji) and blocks without the extra blank line', () => {
    const text = '🔥 hot\n\nquote\n\nend';
    const html = entitiesToHtml(text, [{ type: 'bold', offset: 3, length: 3 }, { type: 'blockquote', offset: 8, length: 5 }]);
    expect(html).toBe('🔥 <b>hot</b>\n<blockquote>quote</blockquote>\nend');
  });
});
