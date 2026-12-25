/** Temporary «shop closed» window (Dey 1405). Constants on purpose: no DB, no admin command, it ends by itself. */
export const CLOSED_FROM = new Date('2026-12-22T19:30:00Z'); // 1 Dey 1405, 23:00 Tehran
export const CLOSED_UNTIL = new Date('2026-12-25T17:15:00Z'); // 4 Dey 1405, 20:45 Tehran: the owner reopened early
/** one notice per chat is enough for the whole window */
export const CLOSED_HOURS = (CLOSED_UNTIL.getTime() - CLOSED_FROM.getTime()) / 3_600_000;

export const isClosed = (now: Date): boolean => now >= CLOSED_FROM && now < CLOSED_UNTIL;

export const CLOSED_TEXT =
  '📢 فروشگاه آکادمی مایا تعطیل است\n\n' +
  'از ساعت ۲۳ روز ۱ دی تا ساعت ۲۳ روز ۴ دی، فروش و پشتیبانی متوقف است و امکان ثبت سفارش وجود ندارد.\n\n' +
  'از ساعت ۲۳ روز ۴ دی در خدمت شما هستیم. لطفاً تا آن زمان مبلغی واریز نکنید. ❤️';

/** callback-query popup: Telegram allows at most 200 characters */
export const CLOSED_ALERT = 'فروشگاه آکادمی مایا تا ساعت ۲۳ روز ۴ دی تعطیل است. لطفاً تا آن زمان مبلغی واریز نکنید. ❤️';
