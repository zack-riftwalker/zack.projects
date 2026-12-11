import { describe, expect, it } from 'vitest';
import { matchBrand, normalizeBrandText } from '../../src/miniapp/brands';

const key = (name: string) => matchBrand(name).key;

describe('brand matcher', () => {
  it('the production product names', () => {
    expect(key('جمینای پرو-3ماهه')).toBe('gemini');
    expect(key('جمینای پرو فمیلی-3ماهه')).toBe('gemini');
    expect(key('چت جیپیتی پلاس اکانت آماده - یکماهه')).toBe('chatgpt'); // no ZWNJ
    expect(key('ChatGPT اشتراکی - 4نفره')).toBe('chatgpt');
    expect(key('ChatGPT business(دعوت به ورک اسپیس)')).toBe('chatgpt');
    expect(key('Notion AI - سه ماهه')).toBe('notion');
  });

  it('Persian and Latin, any case, spacing, ZWNJ, RLM and Arabic letters', () => {
    expect(key('‏چت‌جی‌پی‌تی پلاس')).toBe('chatgpt');
    expect(key('چت جی پی تی')).toBe('chatgpt');
    expect(key('CHAT GPT plus')).toBe('chatgpt');
    expect(key('Open AI API')).toBe('chatgpt');
    expect(key('GEMINI advanced')).toBe('gemini');
    expect(key('جميناي')).toBe('gemini'); // Arabic ي
    expect(key('نوشن پلاس')).toBe('notion');
    expect(key('Claude Pro')).toBe('claude');
    expect(key('کلود پرو')).toBe('claude');
  });

  it('every listed brand under its own name, with an icon', () => {
    const cases: [string, string, string][] = [
      ['Cursor Pro', 'cursor', 'Cursor'], ['Perplexity Pro', 'perplexity', 'Perplexity'], ['Midjourney Standard', 'midjourney', 'Midjourney'],
      ['GitHub Copilot', 'copilot', 'Copilot'], ['Grammarly Premium', 'grammarly', 'Grammarly'], ['JetBrains All Products', 'jetbrains', 'JetBrains'],
      ['Adobe Firefly', 'firefly', 'Firefly'], ['Gemini', 'gemini', 'جمینای'], ['ChatGPT', 'chatgpt', 'ChatGPT'], ['Notion', 'notion', 'Notion'], ['Claude', 'claude', 'Claude'],
    ];
    for (const [name, k, label] of cases) {
      const b = matchBrand(name);
      expect(b.key, name).toBe(k);
      expect(b.name, name).toBe(label);
      expect(b.icon, name).toMatch(/^\/miniapp\/brand\/icons\/[\w-]+\.svg$/);
    }
  });

  it('anything else is «سایر» without an icon', () => {
    for (const n of ['اسپاتیفای پریمیوم', 'Canva Pro', '', 'VPN']) expect(matchBrand(n)).toEqual({ key: 'other', name: 'سایر', icon: null });
  });

  it('normalization', () => {
    expect(normalizeBrandText('‏Chat-GPT ۴ نفره')).toBe('chatgptنفره');
    expect(normalizeBrandText('چت‌جی‌پی‌تی')).toBe(normalizeBrandText('چت جیپیتی'));
  });
});
