import { afterEach, expect, vi } from 'vitest';
import { budgets } from './helpers/env';

afterEach(() => {
  const over = budgets.filter((b) => b.exceeded);
  const worst = budgets.reduce((m, b) => Math.max(m, b.used), 0);
  budgets.length = 0;
  expect(over.length, 'an invocation exceeded the 50-call free-plan budget').toBe(0);
  expect(worst).toBeLessThanOrEqual(50);
});

// The real closure window (src/lib/closure.ts) must not leak into tests that use the real clock or dates inside it:
// closure tests set globalThis.__closureOn = true and drive the clock through deps.now.
vi.mock('../src/lib/closure', async (orig) => {
  const m = await orig<typeof import('../src/lib/closure')>();
  return { ...m, isClosed: (now: Date) => !!(globalThis as any).__closureOn && m.isClosed(now) };
});
afterEach(() => { (globalThis as any).__closureOn = false; });
