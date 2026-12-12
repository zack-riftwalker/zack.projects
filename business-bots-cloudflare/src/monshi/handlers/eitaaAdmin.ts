/** Owner commands to connect Monshi to an Eitaa account: /eitaa, /eitaa_login <phone>, /eitaa_code <code>, /eitaa_logout. */
import { API_HASH, API_ID, call, newImei, randomLong } from '../eitaa/client';
import { resetCursor } from '../eitaa/poll';
import { clearSession, loadSession, LOGIN_KEY, saveSession, type EitaaSession } from '../eitaa/session';
import type { MonshiCtx } from '../types';
import { commandArgs } from './common';
import { MirrorDb } from '../mirror/db';
import { extractPost, HTML_OPEN_HINT, isHtmlName, TG_DOWNLOAD_LIMIT } from '../mirror/transform';
import { K_SAVED_PENDING } from '../mirror/worker';

/** Queues the owner's document for the Eitaa Saved Messages; the mirror worker sends it (seconds to a minute). */
async function queueSavedDoc(ctx: MonshiCtx, m: any): Promise<void> {
  const app = ctx.app;
  if (!(await loadSession(app))) return void (await ctx.reply('❌ اول اکانت ایتا را وصل کنید: /eitaa_login'));
  const doc = m.document;
  if ((doc.file_size ?? 0) > TG_DOWNLOAD_LIMIT) return void (await ctx.reply('⚠️ فایل بیشتر از ۲۰ مگابایت است و ربات تلگرام نمی‌تواند دانلودش کند.'));
  // the file's own caption goes along (not the /eitaa command itself)
  const isCmd = /^\/eitaa(@\w+)?\s*$/i.test(m.caption ?? '');
  const p = extractPost({ ...m, chat: { id: m.chat.id }, ...(isCmd ? { caption: undefined, caption_entities: undefined } : {}) });
  const queued = await new MirrorDb(app.raw).enqueue('saved', m.chat.id, m.message_id, 0, null, JSON.stringify(p), app.apps.now().getTime());
  if (!queued) return void (await ctx.reply('این فایل قبلاً فرستاده شده یا در صف است.'));
  await app.ctx.setState(K_SAVED_PENDING, '1');
  await ctx.reply('⏳ فایل «' + (doc.file_name ?? 'بی‌نام') + '» در صف ارسال به Saved Messages ایتا قرار گرفت (چند ثانیه تا ۱ دقیقه).' +
    (isHtmlName(doc.file_name ?? '') ? '\n\nℹ️ فایل HTML در ایتا با نام «file» نشان داده می‌شود (نام اصلی در کپشن است). ' + HTML_OPEN_HINT : ''));
}

const HELP =
  'اتصال منشی به ایتا:\n' +
  '۱) /eitaa_login 09xxxxxxxxx — کد ورود داخل اپ ایتا می‌آید\n' +
  '۲) /eitaa_code 12345 — ورود (پیام حاوی کد بعد از استفاده پاک می‌شود)\n' +
  'قطع اتصال: /eitaa_logout\n\n' +
  'فعلاً همه‌ی پیام‌های ایتا با برچسب 📗 اینجا می‌آید و با Reply جواب می‌دهید (حداکثر حدود ۱ دقیقه تأخیر).';

/** 0913… / +98913… / 98913… → 98913… */
export function normalizePhone(raw: string): string | null {
  const d = raw.replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0)).replace(/\D/g, '');
  const p = d.startsWith('0') ? '98' + d.slice(1) : d;
  return /^98\d{10}$/.test(p) ? p : null;
}

export async function cmdEitaa(ctx: MonshiCtx): Promise<void> {
  // a document with the caption /eitaa, or /eitaa as a reply to one: send that file to the Eitaa Saved Messages
  const docMsg: any = ctx.message?.document ? ctx.message : (ctx.message?.reply_to_message as any)?.document ? ctx.message!.reply_to_message : null;
  if (docMsg) return queueSavedDoc(ctx, docMsg);
  const s = await loadSession(ctx.app);
  await ctx.reply((s ? `✅ ایتا وصل است: ${s.me.name} (${s.me.id})\n\n` : '❌ ایتا وصل نیست.\n\n') + HELP);
}

export async function cmdEitaaLogin(ctx: MonshiCtx): Promise<void> {
  const phone = normalizePhone(commandArgs(ctx)[0] ?? '');
  if (!phone) return void (await ctx.reply('شماره را این‌طور بفرستید: /eitaa_login 09123456789'));
  const imei = newImei();
  try {
    const sent = await call(ctx.app, { token: '', imei }, 'auth.sendCode', {
      phone_number: phone, api_id: API_ID, api_hash: API_HASH, settings: { _: 'codeSettings', flags: 0 },
    });
    await ctx.app.ctx.setState(LOGIN_KEY, JSON.stringify({ phone, imei, hash: sent.phone_code_hash }));
    await ctx.reply('📨 کد ورود ' + (sent.type?._ === 'auth.sentCodeTypeApp' ? 'داخل اپ ایتا' : 'با پیامک') + ' ارسال شد.\nحالا بفرستید: /eitaa_code 12345');
  } catch (err: any) {
    await ctx.reply('❌ ارسال کد ناموفق بود: ' + (err?.message ?? 'نامشخص'));
  }
}

export async function cmdEitaaCode(ctx: MonshiCtx): Promise<void> {
  const code = (commandArgs(ctx)[0] ?? '').replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0));
  await ctx.deleteMessage().catch(() => {}); // the code shouldn't stay in the chat
  const pending = await ctx.app.ctx.getState(LOGIN_KEY);
  if (!pending) return void (await ctx.reply('اول /eitaa_login را بزنید.'));
  if (!/^\d{4,6}$/.test(code)) return void (await ctx.reply('کد را این‌طور بفرستید: /eitaa_code 12345'));
  const { phone, imei, hash } = JSON.parse(pending);
  let auth;
  try {
    auth = await call(ctx.app, { token: '', imei }, 'auth.signIn', { phone_number: phone, phone_code_hash: hash, phone_code: code });
  } catch (err: any) {
    const msg = String(err?.message ?? '');
    return void (await ctx.reply(msg.includes('PASSWORD')
      ? '❌ این اکانت رمز دومرحله‌ای دارد که فعلاً پشتیبانی نمی‌شود.'
      : '❌ ورود ناموفق بود (' + (msg || 'نامشخص') + '). اگر کد منقضی شده، دوباره /eitaa_login بزنید.'));
  }
  if (auth?._ !== 'auth.authorization' || !auth.token) return void (await ctx.reply('❌ ورود ناموفق بود: ' + (auth?._ ?? 'پاسخ نامعتبر')));
  const name = [auth.user?.first_name, auth.user?.last_name].filter(Boolean).join(' ') || '—';
  const old = await loadSession(ctx.app);
  // don't leave the previous login active on Eitaa's side
  if (old) await call(ctx.app, old, 'auth.logOut').catch((err) => console.warn('Eitaa logOut of the old session failed', err?.message));
  const s: EitaaSession = { token: auth.token, imei, me: { id: String(auth.user?.id), name }, sid: randomLong() };
  await saveSession(ctx.app, s);
  await ctx.app.ctx.deleteState(LOGIN_KEY);
  // start from this moment (if it fails, the first poll does it)
  await resetCursor(ctx.app, s).catch((err) => console.warn('Eitaa getState after login failed', err?.message));
  await ctx.reply(`✅ ایتا وصل شد: ${name}\nاز همین الان پیام‌های جدید ایتا اینجا می‌آید.`);
}

export async function cmdEitaaLogout(ctx: MonshiCtx): Promise<void> {
  const s = await loadSession(ctx.app);
  if (!s) return void (await ctx.reply('ایتا وصل نیست.'));
  await call(ctx.app, s, 'auth.logOut').catch((err) => console.warn('Eitaa logOut failed', err?.message));
  await clearSession(ctx.app);
  await ctx.reply('✅ اتصال ایتا قطع شد.');
}
