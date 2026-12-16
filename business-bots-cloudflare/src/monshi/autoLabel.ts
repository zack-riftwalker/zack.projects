/**
 * The label every automatic customer-facing reply ends with (FAQ answers, greeting, order status, after-hours ack,
 * Eitaa menu/price/product replies), so customers don't take a bot reply for the owner's own. NOT used for what the
 * owner/staff send through the bot (reply bridge, 📚 FAQ buttons) nor for admin notifications and mirror posts.
 */
export const AUTO_REPLY_FOOTER = '\n\n🤖 پاسخ خودکار ربات';
/** Telegram's and (assumed) Eitaa's limit for one text message, in UTF-16 units. */
export const MAX_MESSAGE_CHARS = 4096;

interface Span { offset: number; length: number }

/** Cuts `text` to `max` UTF-16 units without splitting a surrogate pair, marking the cut with «…». */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = Math.max(0, max - 1);
  const c = text.charCodeAt(cut - 1);
  if (c >= 0xd800 && c <= 0xdbff) cut -= 1; // don't leave half an emoji
  return text.slice(0, cut) + '…';
}

/** text + footer; a body too long for the limit is shortened (the footer always stays). Entities keep valid offsets. */
export function withAutoFooter<E extends Span>(text: string, entities: E[] = [], limit = MAX_MESSAGE_CHARS): { text: string; entities: E[] } {
  if (text.endsWith(AUTO_REPLY_FOOTER)) return { text, entities };
  const room = limit - AUTO_REPLY_FOOTER.length;
  const body = clip(text, room);
  const kept = body === text ? entities : entities
    .filter((e) => e.offset < body.length - 1)
    .map((e) => (e.offset + e.length > body.length - 1 ? { ...e, length: body.length - 1 - e.offset } : e));
  return { text: body + AUTO_REPLY_FOOTER, entities: kept };
}

/** Plain-text convenience: the string to send. */
export const autoReplyText = (text: string): string => withAutoFooter(text).text;
