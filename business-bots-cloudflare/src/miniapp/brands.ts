/**
 * Brand categories of the mini app: a product without a store group is filed under the AI brand its name mentions
 * (Persian or Latin, case/space/ZWNJ-insensitive), so the catalog has categories even before the owner makes groups.
 */

export interface Brand { key: string; name: string; icon: string | null }

const ICONS = '/miniapp/brand/icons/';

/** checked in order: the first brand whose alias appears in the normalized name wins */
const BRANDS: (Brand & { aliases: string[] })[] = [
  { key: 'gemini', name: 'جمینای', icon: ICONS + 'gemini-color.svg', aliases: ['gemini', 'جمینای', 'جمنای', 'جیمینای', 'جمینی'] },
  { key: 'chatgpt', name: 'ChatGPT', icon: ICONS + 'openai.svg', aliases: ['chatgpt', 'openai', 'چتجیپیتی', 'چتجیبیتی', 'جیپیتی', 'gpt', 'اپنایآی', 'اوپنایآی'] },
  { key: 'notion', name: 'Notion', icon: ICONS + 'notion.svg', aliases: ['notion', 'نوشن', 'نوتیون', 'ناشن'] },
  { key: 'claude', name: 'Claude', icon: ICONS + 'claude.svg', aliases: ['claude', 'کلود', 'کلاد'] },
  { key: 'cursor', name: 'Cursor', icon: ICONS + 'cursor.svg', aliases: ['cursor', 'کرسر', 'کورسور'] },
  { key: 'perplexity', name: 'Perplexity', icon: ICONS + 'perplexity.svg', aliases: ['perplexity', 'پرپلکسیتی', 'پرپلکسیتی'] },
  { key: 'midjourney', name: 'Midjourney', icon: ICONS + 'midjourney.svg', aliases: ['midjourney', 'میدجرنی', 'میدجورنی', 'میدجرنی'] },
  { key: 'copilot', name: 'Copilot', icon: ICONS + 'githubcopilot.svg', aliases: ['copilot', 'کوپایلوت'] },
  { key: 'grammarly', name: 'Grammarly', icon: ICONS + 'catalog-grammarly.svg', aliases: ['grammarly', 'گرامرلی'] },
  { key: 'jetbrains', name: 'JetBrains', icon: ICONS + 'catalog-jetbrains.svg', aliases: ['jetbrains', 'جتبرینز', 'جتبرینز'] },
  { key: 'firefly', name: 'Firefly', icon: ICONS + 'adobefirefly-color.svg', aliases: ['firefly', 'فایرفلای'] },
];

export const OTHER_BRAND: Brand = { key: 'other', name: 'سایر', icon: null };

/** lower case, Arabic ي/ك → Persian, digits/space/ZWNJ/marks/punctuation removed */
export function normalizeBrandText(s: string): string {
  return String(s ?? '').toLowerCase()
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه')
    .replace(/[ً-ٰٟ]/g, '') // harakat
    .replace(/[^a-z؀-ۿ]/g, '')
    .replace(/[۰-۹٠-٩]/g, '');
}

const NORMALIZED = BRANDS.map((b) => ({ ...b, n: b.aliases.map(normalizeBrandText) }));

export function matchBrand(name: string): Brand {
  const t = normalizeBrandText(name);
  const b = NORMALIZED.find((x) => x.n.some((a) => a && t.includes(a)));
  return b ? { key: b.key, name: b.name, icon: b.icon } : OTHER_BRAND;
}
