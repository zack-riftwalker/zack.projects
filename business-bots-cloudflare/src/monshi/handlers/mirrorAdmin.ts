/**
 * Telegram channel → Eitaa channel mirror: the bot side. Channel posts of the ONE configured channel are queued
 * (mirror_posts) and answered at once; the worker (fast poller / cron) publishes them on Eitaa. Owner commands:
 * /mirror, /mirror_setup, /mirror_eitaa @channel, /mirror_on, /mirror_off, /mirror_map, /mirror_unmap.
 */
import { Markup } from '../../lib/markup';
import { call } from '../eitaa/client';
import { loadSession } from '../eitaa/session';
import { eitaaInputChannel, K_EITAA, K_ENABLED, K_FLOOD, K_MAP, K_TG, loadMirrorConfig, type EitaaChannel, type TgChannel } from '../mirror/config';
import { MirrorDb } from '../mirror/db';
import { runFwdDebug, runMirrorDebug, type DebugMode } from '../mirror/debug';
import { MAX_LAST, mirrorLast, mirrorOne, parsePostRef } from '../mirror/backfill';
import { cleanUsername, extractPost, TYPE_FA, type MirrorPayload } from '../mirror/transform';
import type { MonshiCtx } from '../types';
import { MONSHI_ALLOWED_UPDATES, MONSHI_MAX_CONNECTIONS } from '../../setup';
import { adminGuard, commandArgs } from './common';

const SETUP =
  '🔁 انتشار خودکار پست‌های کانال تلگرام در کانال ایتا\n\n' +
  '۱) اکانت ایتای منشی باید وصل باشد (/eitaa) و در کانال ایتا «ادمین» با اجازه‌ی ارسال پیام باشد.\n' +
  '۲) کانال ایتا را معرفی کنید: /mirror_eitaa @آیدی_کانال_ایتا\n' +
  '۳) این ربات را در کانال تلگرام «ادمین» کنید (اجازه‌ی ارسال پیام کافی است). همان لحظه کانال خودکار شناسایی می‌شود.\n' +
  '   اگر شناسایی نشد: یک پست از کانال را برای همین ربات فوروارد کنید (بعد از زدن /mirror_setup).\n' +
  '۴) از این به بعد هر پست جدید کانال تلگرام حداکثر حدود ۱ دقیقه بعد در ایتا هم منتشر می‌شود.\n\n' +
  'تبدیل آیدی‌ها: /mirror_map @آیدی_تلگرام @آیدی_ایتا — فهرست: /mirror_map — حذف: /mirror_unmap @آیدی_تلگرام\n' +
  'خاموش/روشن: /mirror_off  /mirror_on — وضعیت و حذف پست‌ها: /mirror\n' +
  'پست‌های قبلی: /mirror_post <لینک پست> (یک پست) — /mirror_last 2 (چند پست آخر، حداکثر ' + MAX_LAST + ')\n\n' +
  'مثال: کانال تلگرام @mai_academia و کانال ایتا @mai_academia → /mirror_eitaa @mai_academia';

const now = (ctx: MonshiCtx): number => ctx.app.apps.now().getTime();

// ─── incoming channel posts ─────────────────────────────────────────────────

/** channel_post / edited_channel_post: queue it if it comes from the configured channel; everything else is ignored. */
export async function onChannelPost(ctx: MonshiCtx): Promise<void> {
  const edited = !!ctx.update.edited_channel_post;
  const m: any = ctx.update.channel_post ?? ctx.update.edited_channel_post;
  if (!m?.chat) return;
  const cfg = await loadMirrorConfig(ctx.app);
  if (!cfg.active || cfg.tg!.id !== m.chat.id) return;
  const p = extractPost(m);
  const db = new MirrorDb(ctx.app.raw);
  // a retried webhook (same post, or same edit_date) is ignored by the unique index
  const queued = await db.enqueue(edited ? 'edit' : 'post', m.chat.id, m.message_id, edited ? (m.edit_date ?? 0) || now(ctx) : 0, p.media_group_id ?? null, JSON.stringify(p), now(ctx));
  if (queued) console.log('🔁 [Mirror] queued ' + (edited ? 'edit of ' : '') + p.type + ' ' + m.message_id);
}

/** The bot was made admin of a channel by the owner → that channel becomes the source (or it lost access: warn). */
export async function onMyChatMember(ctx: MonshiCtx): Promise<void> {
  const u = ctx.update.my_chat_member;
  if (!u || u.chat.type !== 'channel') return;
  const app = ctx.app;
  const cfg = await loadMirrorConfig(app);
  const status = u.new_chat_member.status;
  if (status === 'administrator' && u.from.id === app.cfg.adminId) {
    if (cfg.tg?.id === u.chat.id) return;
    await setSource(ctx, { id: u.chat.id, title: u.chat.title, username: (u.chat as any).username });
    await app.api.sendMessage(app.cfg.adminId, '✅ کانال تلگرام «' + u.chat.title + '» برای انتشار در ایتا ثبت شد.' + (cfg.tg ? '\n(کانال قبلی «' + (cfg.tg.title ?? cfg.tg.id) + '» دیگر منتشر نمی‌شود.)' : '') + nextStep(cfg.eitaa !== null));
    return;
  }
  if (cfg.tg?.id === u.chat.id && (status === 'left' || status === 'kicked' || status === 'member')) {
    await app.api.sendMessage(app.cfg.adminId, '⚠️ ربات دیگر ادمین کانال «' + u.chat.title + '» نیست؛ پست‌های جدید در ایتا منتشر نمی‌شوند. دوباره ادمینش کنید.');
  }
}

const nextStep = (hasEitaa: boolean): string =>
  hasEitaa ? '\nاز این به بعد پست‌های جدید در ایتا هم منتشر می‌شوند. وضعیت: /mirror' : '\nقدم بعد: /mirror_eitaa @آیدی_کانال_ایتا';

async function setSource(ctx: MonshiCtx, ch: TgChannel): Promise<void> {
  await ctx.app.ctx.setState(K_TG, JSON.stringify(ch));
}

/** /mirror_setup armed: the owner forwards one post of the channel. Returns false (→ next handler) for anything else. */
export async function onOwnerForward(ctx: MonshiCtx, next: () => Promise<void>): Promise<void> {
  const origin: any = ctx.message?.forward_origin;
  if (!ctx.session.mirror_await_forward || origin?.type !== 'channel') return next();
  delete ctx.session.mirror_await_forward;
  const chat = origin.chat;
  await setSource(ctx, { id: chat.id, title: chat.title, username: chat.username });
  let admin = false;
  try {
    const m = await ctx.api.getChatMember(chat.id, ctx.me.id);
    admin = m.status === 'administrator';
  } catch {
    admin = false;
  }
  const cfg = await loadMirrorConfig(ctx.app);
  await ctx.reply('✅ کانال «' + (chat.title ?? chat.id) + '» ثبت شد.' + (admin ? nextStep(cfg.eitaa !== null) : '\n⚠️ ربات هنوز ادمین این کانال نیست؛ تا ادمینش نکنید پستی به ربات نمی‌رسد.'));
}

// ─── owner commands ─────────────────────────────────────────────────────────

const ICON: Record<string, string> = { text: '📝', photo: '🖼', video: '🎬', animation: '🎞', document: '📎', audio: '🎵', voice: '🎤', video_note: '⏺', unsupported: '❔' };

export async function cmdMirror(ctx: MonshiCtx): Promise<void> {
  const app = ctx.app;
  const cfg = await loadMirrorConfig(app);
  const session = await loadSession(app);
  const db = new MirrorDb(app.raw);
  const [counts, recent] = await Promise.all([db.counts(), db.recent(10)]);
  const flood = Number((await app.ctx.getState(K_FLOOD)) ?? 0);
  const lines = [
    '🔁 انتشار کانال تلگرام در ایتا: ' + (cfg.active ? '✅ روشن' : cfg.on ? '⏸ تنظیم نشده' : '⏸ خاموش (/mirror_on)'),
    'کانال تلگرام: ' + (cfg.tg ? (cfg.tg.title ?? '') + (cfg.tg.username ? ' @' + cfg.tg.username : '') + ' (' + cfg.tg.id + ')' : '— (ربات را ادمین کانال کنید؛ /mirror_setup)'),
    'کانال ایتا: ' + (cfg.eitaa ? (cfg.eitaa.title ?? '') + (cfg.eitaa.username ? ' @' + cfg.eitaa.username : '') : '— (/mirror_eitaa @آیدی)'),
    'اکانت ایتای منشی: ' + (session ? session.me.name : '❌ وصل نیست (/eitaa)'),
    'در صف: ' + ((counts.pending ?? 0) + (counts.sending ?? 0)) + ' · منتشرشده: ' + (counts.sent ?? 0) + ' · ناموفق: ' + (counts.failed ?? 0),
  ];
  if (flood > now(ctx)) lines.push('⏳ ایتا محدودیت سرعت گذاشته؛ ادامه از ' + Math.ceil((flood - now(ctx)) / 60000) + ' دقیقه‌ی دیگر');
  const buttons: any[][] = [];
  if (recent.length) {
    lines.push('', 'آخرین پست‌های منتشرشده (برای حذف از ایتا دکمه‌ی همان شماره را بزنید):');
    recent.forEach((r, i) => {
      const p: MirrorPayload = JSON.parse(r.payload);
      const t = p.text.replace(/\s+/g, ' ').trim();
      lines.push((i + 1) + ') ' + (ICON[p.type] ?? '') + ' ' + (t ? (t.length > 40 ? t.slice(0, 40) + '…' : t) : TYPE_FA[p.type]));
    });
    for (let i = 0; i < recent.length; i += 5) {
      buttons.push(recent.slice(i, i + 5).map((r, j) => Markup.button.callback('🗑 ' + (i + j + 1), 'mirdel:' + r.id)));
    }
  }
  if (!cfg.tg || !cfg.eitaa) lines.push('', 'راهنمای راه‌اندازی: /mirror_setup');
  await ctx.reply(lines.join('\n'), buttons.length ? Markup.inlineKeyboard(buttons) : {});
}

export async function cmdMirrorSetup(ctx: MonshiCtx): Promise<void> {
  ctx.session.mirror_await_forward = true;
  await ctx.reply(SETUP);
  const note = await refreshWebhook(ctx);
  if (note) await ctx.reply(note);
}

/**
 * A webhook registered before the mirror existed doesn't receive channel posts: re-register it with Monshi's full
 * allowed_updates — same URL, same secret token (without it every webhook call would be rejected). Nothing to do → null.
 */
export async function refreshWebhook(ctx: MonshiCtx): Promise<string | null> {
  const app = ctx.app;
  try {
    const info = await app.api.getWebhookInfo();
    const have = new Set(info.allowed_updates ?? []);
    // no allowed_updates = Telegram's default set: register the explicit list anyway, as /setup does
    if (info.url && info.allowed_updates && MONSHI_ALLOWED_UPDATES.every((u) => have.has(u as any))) return null;
    const secret = app.apps.env.WEBHOOK_SECRET;
    if (!info.url || !secret) return '⚠️ برای دریافت پست‌های کانال، یک بار /setup را اجرا کنید (وب‌هوک ربات باید دوباره ثبت شود).';
    await app.api.setWebhook(info.url, {
      secret_token: secret,
      allowed_updates: MONSHI_ALLOWED_UPDATES as any,
      max_connections: MONSHI_MAX_CONNECTIONS,
      drop_pending_updates: false,
    });
    return '✅ دریافت پست‌های کانال فعال شد';
  } catch (err: any) {
    console.warn('⚠️ [Mirror] webhook refresh failed:', err?.description ?? err?.message ?? err);
    return '⚠️ فعال کردن دریافت پست‌های کانال ناموفق بود؛ لطفاً یک بار /setup را اجرا کنید.';
  }
}

export async function cmdMirrorEitaa(ctx: MonshiCtx): Promise<void> {
  const username = cleanUsername(commandArgs(ctx)[0] ?? '');
  if (!username) return void (await ctx.reply('آیدی کانال ایتا را این‌طور بفرستید: /mirror_eitaa @my_channel'));
  const s = await loadSession(ctx.app);
  if (!s) return void (await ctx.reply('❌ اول اکانت ایتا را وصل کنید: /eitaa'));
  let r;
  try {
    r = await call(ctx.app, s, 'contacts.resolveUsername', { username });
  } catch (err: any) {
    return void (await ctx.reply('❌ کانال پیدا نشد: ' + (err?.message ?? 'نامشخص')));
  }
  const id = String(r?.peer?.channel_id ?? '');
  const ch = (r?.chats ?? []).find((c: any) => String(c.id) === id && c._ === 'channel');
  if (!ch || !ch.access_hash) return void (await ctx.reply('❌ «' + username + '» در ایتا یک کانال نیست.'));
  const value: EitaaChannel = { id, access_hash: String(ch.access_hash), title: ch.title, username: ch.username ?? username };
  await ctx.app.ctx.setState(K_EITAA, JSON.stringify(value));
  const cfg = await loadMirrorConfig(ctx.app);
  const admin = !!ch.pFlags?.creator || !!ch.admin_rights;
  await ctx.reply('✅ کانال ایتا ثبت شد: ' + (ch.title ?? username) +
    (admin ? '' : '\n⚠️ به نظر می‌رسد اکانت ایتای منشی ادمین این کانال نیست؛ تا ادمینش نکنید انتشار ناموفق می‌شود.') +
    (cfg.tg ? '\nاز این به بعد پست‌های جدید «' + (cfg.tg.title ?? cfg.tg.id) + '» در ایتا هم منتشر می‌شوند.' : '\nقدم بعد: ربات را ادمین کانال تلگرام کنید (/mirror_setup).'));
}

export async function cmdMirrorOn(ctx: MonshiCtx): Promise<void> {
  await ctx.app.ctx.setState(K_ENABLED, '1');
  const cfg = await loadMirrorConfig(ctx.app);
  await ctx.reply(cfg.active ? '✅ انتشار در ایتا روشن شد (فقط پست‌های جدید).' : '✅ روشن شد، ولی هنوز تنظیم کامل نیست: /mirror_setup');
}

export async function cmdMirrorOff(ctx: MonshiCtx): Promise<void> {
  await ctx.app.ctx.setState(K_ENABLED, '0');
  await ctx.reply('⏸ انتشار در ایتا خاموش شد. پست‌هایی که در این مدت در تلگرام بگذارید بعداً منتشر نمی‌شوند. روشن کردن: /mirror_on');
}

async function saveMap(ctx: MonshiCtx, map: Record<string, string>): Promise<void> {
  await ctx.app.ctx.setState(K_MAP, JSON.stringify(map));
}

export async function cmdMirrorMap(ctx: MonshiCtx): Promise<void> {
  const args = commandArgs(ctx);
  const { map } = await loadMirrorConfig(ctx.app);
  if (!args.length) {
    const entries = Object.entries(map);
    return void (await ctx.reply(entries.length
      ? 'تبدیل آیدی‌ها در متن پست‌ها (تلگرام ← ایتا):\n' + entries.map(([t, e]) => '@' + t + ' → @' + e).join('\n') + '\n\nحذف: /mirror_unmap @آیدی_تلگرام'
      : 'هنوز تبدیلی ثبت نشده.\nمثال: /mirror_map @support_tg @support_eitaa\n(آیدی و لینک t.me آن در متن پست‌ها به آیدی/لینک ایتا تبدیل می‌شود)'));
  }
  const tg = cleanUsername(args[0] ?? '');
  const eitaa = cleanUsername(args[1] ?? '');
  if (!tg || !eitaa) return void (await ctx.reply('این‌طور بفرستید: /mirror_map @آیدی_تلگرام @آیدی_ایتا'));
  await saveMap(ctx, { ...map, [tg.toLowerCase()]: eitaa });
  await ctx.reply('✅ از این به بعد @' + tg + ' در ایتا @' + eitaa + ' نوشته می‌شود.');
}

export async function cmdMirrorUnmap(ctx: MonshiCtx): Promise<void> {
  const tg = cleanUsername(commandArgs(ctx)[0] ?? '')?.toLowerCase();
  const { map } = await loadMirrorConfig(ctx.app);
  if (!tg || !(tg in map)) return void (await ctx.reply('این آیدی در فهرست نیست. فهرست: /mirror_map'));
  delete map[tg];
  await saveMap(ctx, map);
  await ctx.reply('✅ تبدیل @' + tg + ' حذف شد.');
}

export async function cmdMirrorPost(ctx: MonshiCtx): Promise<void> {
  const cfg = await loadMirrorConfig(ctx.app);
  if (!cfg.active) return void (await ctx.reply('اول راه‌اندازی را کامل کنید: /mirror_setup'));
  const ref = commandArgs(ctx)[0] ?? '';
  const id = parsePostRef(ref, cfg.tg!);
  if (!id) return void (await ctx.reply('لینک یا شماره‌ی یک پست همین کانال را بفرستید، مثلاً:\n/mirror_post https://t.me/' + (cfg.tg!.username ?? 'c/…') + '/123'));
  const r = await mirrorOne(ctx.app, cfg.tg!, id);
  await ctx.reply(r.result === 'queued' ? '⏳ پست ' + id + ' در صف انتشار ایتا قرار گرفت (چند ثانیه تا ۱ دقیقه).'
    : r.result === 'requeued' ? '🔁 پست ' + id + ' قبلاً ناموفق بود یا در کانال ایتا دیده نشد؛ دوباره در صف انتشار ایتا قرار گرفت.'
    : r.result === 'maybe_sent' ? '⚠️ ارسال قبلی این آلبوم شاید به ایتا رسیده باشد (خطای شبکه)؛ برای جلوگیری از انتشار دوباره، دوباره فرستاده نمی‌شود. کانال ایتا را چک کنید.'
    : r.result === 'exists' ? 'این پست قبلاً در ایتا منتشر شده یا در صف است.'
    : '❌ پست ' + id + ' خوانده نشد: ' + r.error);
}

export async function cmdMirrorLast(ctx: MonshiCtx): Promise<void> {
  const cfg = await loadMirrorConfig(ctx.app);
  if (!cfg.active) return void (await ctx.reply('اول راه‌اندازی را کامل کنید: /mirror_setup'));
  const raw = (commandArgs(ctx)[0] ?? '1').replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0));
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LAST) return void (await ctx.reply('تعداد را بین ۱ و ' + MAX_LAST + ' بفرستید: /mirror_last 2'));
  const r = await mirrorLast(ctx.app, cfg.tg!, n);
  if ('error' in r) return void (await ctx.reply('❌ ' + r.error));
  await ctx.reply((r.queued ? '⏳ ' + r.queued + ' پیام از ' + r.posts + ' پست آخر به ترتیب در صف انتشار ایتا قرار گرفت (چند ثانیه تا ۱ دقیقه).' : r.requeued ? '' : 'پستی به صف اضافه نشد.') +
    (r.requeued ? (r.queued ? '\n' : '') + '🔁 ' + r.requeued + ' پیام ناموفق دوباره در صف قرار گرفت.' : '') +
    (r.unsafe.length ? '\n⚠️ آلبوم ' + r.unsafe.join('، ') + ' شاید قبلاً به ایتا رسیده باشد؛ دوباره فرستاده نشد.' : '') +
    (r.exists ? '\n' + r.exists + ' پیام قبلاً منتشر شده یا در صف بود.' : '') +
    (r.failed.length ? '\n⚠️ خوانده نشد: ' + r.failed.join('، ') : ''));
}

/** /mirror_debug: tries the ways of sending a photo to the owner's own Saved Messages in Eitaa and reports each answer. */
export async function cmdMirrorDebug(ctx: MonshiCtx): Promise<void> {
  const s = await loadSession(ctx.app);
  if (!s) return void (await ctx.reply('❌ اول اکانت ایتا را وصل کنید: /eitaa'));
  const arg = commandArgs(ctx)[0];
  if (arg === 'fwd') {
    const cfg = await loadMirrorConfig(ctx.app);
    if (!cfg.eitaa) return void (await ctx.reply('اول کانال ایتا را تنظیم کنید: /mirror_eitaa'));
    await ctx.reply('🧪 آزمایش روش‌های رسیدن عکس به کانال ایتا (یک عکس آزمایشی به کانال می‌رود و بلافاصله پاک می‌شود)…');
    const f = await runFwdDebug(ctx.app, s, cfg.eitaa);
    return void (await ctx.reply(
      '🧪 نتیجه‌ی آزمایش فوروارد/ارسال به کانال\n\n' + f.results.map((x) => (x.ok ? '✅ ' : '❌ ') + x.name + '\n   ' + x.detail).join('\n') +
      '\n\n' + (f.cleaned ? 'پیام آزمایشی Saved Messages پاک شد.' : '⚠️ پیام آزمایشی Saved Messages پاک نشد؛ دستی پاکش کنید.') + '\nاین پیام را برای پشتیبانی/توسعه‌دهنده بفرستید.',
      { link_preview_options: { is_disabled: true } },
    ));
  }
  const mode: DebugMode = arg === 'hosts' ? 'hosts' : arg === 'html2' ? 'html2' : arg === 'html3' ? 'html3' : arg === 'doc' || arg === 'html' ? 'doc' : 'sizes';
  await ctx.reply('🧪 آزمایش ارسال ' + (mode === 'doc' || mode === 'html2' || mode === 'html3' ? 'فایل (سند)' : 'عکس') + ' به Saved Messages ایتای خودتان (عمومی نیست)…');
  const r = await runMirrorDebug(ctx.app, s, mode);
  const ok = r.results.find((x) => x.ok);
  await ctx.reply(
    '🧪 نتیجه‌ی آزمایش آپلود ایتا (upload host: ' + r.host.replace(/^https:\/\//, '').replace(/\/.*$/, '') + ')\n\n' +
    r.results.map((x) => (x.ok ? '✅ ' : '❌ ') + x.name + '\n   ' + x.detail).join('\n') +
    '\n\n' + (ok ? '✅ روش موفق پیدا شد' + (r.deleted ? ' (پیام آزمایشی پاک شد).' : r.deleted === false ? ' (پیام آزمایشی پاک نشد؛ دستی پاکش کنید).' : '.') : '❌ هیچ روشی موفق نشد.') +
    ((mode === 'html2' || mode === 'html3') && ok ? '\n📂 فایل‌های موفق در Saved Messages ایتا مانده‌اند: در ایتا (و بعد از فوروارد به یک نفر دیگر) ببینید کدام در مرورگر به‌صورت صفحه (نه کد) باز می‌شود؛ نتیجه را بگویید و بعد پاکشان کنید.' : '') +
    '\nاین پیام را برای پشتیبانی/توسعه‌دهنده بفرستید.',
    { link_preview_options: { is_disabled: true } },
  );
}

// ─── delete buttons ─────────────────────────────────────────────────────────

/** mirdel:<id> asks, mirdelok:<id> deletes the post (and its album) from the Eitaa channel, mirdelno:<id> keeps it. Owner only. */
export const onMirrorCallback = adminGuard(async (ctx) => {
  const data = ctx.callbackQuery?.data ?? '';
  const [action, raw] = data.split(':');
  const id = Number(raw);
  const app = ctx.app;
  if (action === 'mirdelno') {
    await ctx.answerCallbackQuery({ text: 'حذف نشد' });
    return;
  }
  const db = new MirrorDb(app.raw);
  const unit = Number.isInteger(id) ? await db.unit(id) : [];
  const ids = [...new Set(unit.filter((r) => r.status === 'sent').flatMap((r) => JSON.parse(r.eitaa_msg_ids ?? '[]') as (number | null)[]).filter((x): x is number => typeof x === 'number'))];
  if (!ids.length) {
    await ctx.answerCallbackQuery({ text: unit.some((r) => r.status === 'deleted') ? 'قبلاً حذف شده' : 'پیامی برای حذف پیدا نشد', show_alert: true });
    return;
  }
  // sent to an Eitaa channel that is no longer the configured one: the same ids there are other posts
  const leader = unit.find((r) => r.id === id);
  const sentTo = leader ? await db.channelOf(leader) : undefined;
  const cfg = await loadMirrorConfig(app);
  if (sentTo !== undefined && sentTo !== cfg.eitaa?.id) {
    await ctx.answerCallbackQuery({ text: 'این پست در کانال ایتای قبلی منتشر شده؛ لطفاً از خود ایتا حذفش کنید.', show_alert: true });
    return;
  }
  if (action === 'mirdel') {
    await ctx.answerCallbackQuery();
    await ctx.reply('این پست' + (ids.length > 1 ? ' (' + ids.length + ' پیام)' : '') + ' از کانال ایتا حذف شود؟', Markup.inlineKeyboard([[
      Markup.button.callback('🗑 بله، حذف شود', 'mirdelok:' + id), Markup.button.callback('انصراف', 'mirdelno:' + id),
    ]]));
    return;
  }
  if (action !== 'mirdelok') return void (await ctx.answerCallbackQuery());
  const s = await loadSession(app);
  if (!s || !cfg.eitaa) {
    await ctx.answerCallbackQuery({ text: 'ایتا یا کانال ایتا تنظیم نیست', show_alert: true });
    return;
  }
  try {
    await call(app, s, 'channels.deleteMessages', { channel: eitaaInputChannel(cfg.eitaa), id: ids });
  } catch (err: any) {
    await ctx.answerCallbackQuery({ text: '❌ حذف نشد: ' + String(err?.message ?? 'نامشخص').slice(0, 150), show_alert: true });
    return;
  }
  await db.markDeleted(unit.map((r) => r.id), now(ctx));
  await ctx.answerCallbackQuery({ text: 'حذف شد' });
  await ctx.editMessageText('🗑 از کانال ایتا حذف شد.').catch(() => {});
});
