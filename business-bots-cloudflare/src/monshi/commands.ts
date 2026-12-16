/**
 * The owner's ☰ command menu in the monshi bot. Set only for the owner's own chat (scope chat = admin id) on their
 * /start, so customers and notify-only accounts never see admin commands. Every entry must be a command registered
 * for the owner in monshi/bot.ts (a test checks each one answers).
 */
export const MONSHI_ADMIN_COMMANDS: { command: string; description: string }[] = [
  { command: 'menu', description: '📋 منوی دکمه‌ای' },
  { command: 'status', description: '📊 وضعیت کلی منشی' },
  { command: 'faq_learn', description: '🧠 یادگیری سؤال‌های پرتکرار از چت‌ها' },
  { command: 'faq_review', description: '📝 بررسی پیشنهادهای سؤال آماده' },
  { command: 'faq_list', description: '📚 فهرست سؤال‌های متداول' },
  { command: 'faq_add', description: '➕ افزودن سؤال متداول' },
  { command: 'faq_edit', description: '✏️ ویرایش سؤال متداول (با شماره)' },
  { command: 'unanswered', description: '📥 سؤال‌های بی‌پاسخ' },
  { command: 'orders', description: '🛒 سفارش‌های باز' },
  { command: 'order_add', description: '🧾 ثبت سفارش جدید' },
  { command: 'customer', description: '👤 کارت مشتری (آیدی یا @یوزرنیم)' },
  { command: 'resume_chat', description: '▶️ فعال‌کردن دوباره‌ی یک چت متوقف' },
  { command: 'pause', description: '⏸ توقف پاسخ خودکار' },
  { command: 'resume', description: '▶️ فعال‌سازی پاسخ خودکار' },
  { command: 'stats', description: '📈 آمار' },
  { command: 'digest', description: '🗞 گزارش هفتگی' },
  { command: 'settings', description: '⚙️ تنظیمات' },
  { command: 'hours', description: '🕘 ساعت کاری' },
  { command: 'eitaa', description: '🔗 اتصال منشی به ایتا' },
  { command: 'mirror', description: '🔁 انتشار کانال تلگرام در ایتا' },
  { command: 'store_info', description: '📝 اطلاعات فروشگاه برای دستیار هوشمند' },
  { command: 'assistant', description: '🤖 روشن/خاموش دستیار فروش هوشمند' },
  { command: 'ask_test', description: '🧪 آزمایش دستیار با یک سؤال' },
  { command: 'help', description: '❔ راهنما' },
  { command: 'cancel', description: '✖️ لغو کار نیمه‌تمام' },
];
