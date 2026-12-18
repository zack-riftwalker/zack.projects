/** Owner commands of the grounded sales assistant: /store_info, /assistant, /ask_test. */
import { isAssistantOn, K_ASSISTANT, K_STORE_INFO, MAX_STORE_INFO, runAssistant, storeInfoError } from '../services/assistant';
import type { MonshiCtx } from '../types';
import { commandRest } from './common';

export async function cmdStoreInfo(ctx: MonshiCtx): Promise<void> {
  const app = ctx.app;
  // the text after the command, else the text of the message being replied to
  const arg = commandRest(ctx) || (ctx.message?.reply_to_message as any)?.text?.trim() || '';
  const current = ((await app.ctx.getSetting(K_STORE_INFO)) ?? '').trim();
  if (!arg) {
    await ctx.reply(current
      ? `📝 اطلاعات فروشگاه برای دستیار (${current.length}/${MAX_STORE_INFO}):\n\n${current}\n\nتغییر: /store_info متن جدید — پاک‌کردن: /store_info clear`
      : 'هنوز اطلاعاتی ثبت نشده.\nبعد از دستور، متن را بنویسید (زمان تحویل/فعال‌سازی، روش فعال‌سازی، بازپرداخت، قوانین گارانتی، چیزهایی که نمی‌فروشید، ساعت کاری)، مثلاً:\n/store_info تحویل بین ۱۰ تا ۳۰ دقیقه است…\n(شماره‌کارت نگذارید؛ فقط در مرحله‌ی پرداخت ربات فروشگاه نشان داده می‌شود.)');
    return;
  }
  if (arg.toLowerCase() === 'clear') {
    await app.ctx.setSetting(K_STORE_INFO, '');
    await ctx.reply('✅ اطلاعات فروشگاه پاک شد.');
    return;
  }
  const err = storeInfoError(arg);
  if (err) return void (await ctx.reply(err));
  await app.ctx.setSetting(K_STORE_INFO, arg);
  await ctx.reply(`✅ ذخیره شد (${arg.length}/${MAX_STORE_INFO} نویسه). از این به بعد در هر پاسخ دستیار استفاده می‌شود.`);
}

export async function cmdAssistant(ctx: MonshiCtx): Promise<void> {
  const app = ctx.app;
  const arg = commandRest(ctx).toLowerCase();
  if (arg === 'on' || arg === 'off') {
    if (arg === 'on' && !app.cfg.geminiKey) return void (await ctx.reply('❌ ابتدا GEMINI_API_KEY را تنظیم کنید.'));
    await app.ctx.setSetting(K_ASSISTANT, arg === 'on' ? '1' : '0');
  } else if (arg) return void (await ctx.reply('فرمت: /assistant on  یا  /assistant off'));
  const on = await isAssistantOn(app);
  await ctx.reply(`🤖 دستیار فروش هوشمند اکنون ${on ? 'روشن ✅' : 'خاموش 🚫'} است.\nبرای آزمایش بدون ارسال به مشتری: /ask_test سؤال\nاطلاعات فروشگاه: /store_info`);
}

export async function cmdAskTest(ctx: MonshiCtx): Promise<void> {
  const q = commandRest(ctx);
  if (!q) return void (await ctx.reply('فرمت: /ask_test سؤال مشتری'));
  if (!ctx.app.cfg.geminiKey) return void (await ctx.reply('❌ ابتدا GEMINI_API_KEY را تنظیم کنید.'));
  const r = await runAssistant(ctx.app, q, ctx.app.cfg.adminId);
  const tools = r.tools.length ? r.tools.map((t) => `• ${t.name}(${JSON.stringify(t.args)})`).join('\n') : '—';
  const verdict = r.verdict ? (r.verdict.ok ? '✅ تأیید' : '❌ رد: ' + r.verdict.reasons.join('، ')) : '—';
  const out =
    `🧪 آزمایش دستیار (چیزی برای مشتری ارسال نشد)\n\n` +
    (r.action === 'answer' ? `پاسخ:\n${r.text}` : `نتیجه: واگذاری به انسان (${r.why})`) +
    `\n\nموضوع: ${r.topic ?? '—'}\nابزارها:\n${tools}\nاعتبارسنجی: ${verdict}`;
  await ctx.reply(out.length > 4000 ? out.slice(0, 3990) + '\n…' : out, { link_preview_options: { is_disabled: true } });
}
