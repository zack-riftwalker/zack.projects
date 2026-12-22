import { createApps, type Deps } from './apps';
import type { Env } from './env';
import { isClosed } from './lib/closure';
import { getAppState, setAppState } from './lib/appstate';
import { tehranParts, utcIsoNow } from './lib/time';
import { processBroadcastBatch } from './store/broadcast';
import { notifyAll } from './monshi/handlers/common';
import { buildDigest } from './monshi/services/digest';
import { runFaqLearnTick } from './monshi/services/faqLearn';
import { announceFaqLearn } from './monshi/handlers/faqLearnAdmin';
import { CRON_RESERVE, pollEitaa } from './monshi/eitaa/poll';
import { fastPollerAlive } from './monshi/eitaa/poller';
import { processMirror } from './monshi/mirror/worker';
import { checkStalledOrders, sendCartReminders, sendReminders } from './store/scheduler';
import { applyPriceSchedules } from './store/priceSchedule';
import { sweepReferralRewards } from './store/referrals';
import { processSupplierSync } from './store/suppliers/sync';
import { processSupplierWork } from './store/suppliers/engine';

const REMINDER_HOUR_TEHRAN = 11;

async function guarded(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err: any) {
    console.error('❌ [Cron] ' + name + ' failed:', err?.message ?? err);
  }
}

/** One tick of the every-minute cron: incremental, idempotent jobs sharing one 50-call budget. */
export async function runCron(env: Env, now: Date = new Date(), deps: Deps = {}): Promise<void> {
  const apps = createApps(env, deps);
  const t = tehranParts(now);
  const closed = isClosed(now); // shop closed: no customer-facing nudges (they catch up after the reopening)

  // Monshi on Eitaa: the fast poller (every few seconds) does it; this tick polls only when that one is down
  if (apps.monshi) {
    const monshi = apps.monshi;
    let polled = false;
    await guarded('eitaa-poll', async () => {
      if (!(await fastPollerAlive(env, apps))) {
        polled = true;
        await pollEitaa(monshi);
      }
    });
    // the Telegram → Eitaa channel mirror runs in the fast poller too; here only when that one is down
    if (polled) await guarded('channel-mirror', () => processMirror(monshi, { reserve: CRON_RESERVE }));
  }

  // Monshi: forget old «reply to a notification» links once a day (04:xx Tehran)
  if (apps.monshi && t.hour === 4) {
    const monshi = apps.monshi;
    await guarded('notify-links-cleanup', async () => {
      if ((await monshi.ctx.getState('notify_links_cleanup_day')) === t.day) return;
      await monshi.db.deleteNotifyLinksBefore(utcIsoNow(new Date(now.getTime() - 30 * 86400000)));
      await monshi.db.deleteAssistantCountersBefore(new Date(now.getTime() - 2 * 3600_000).toISOString()); // hourly per-chat assistant counters
      await monshi.ctx.setState('notify_links_cleanup_day', t.day);
    });
  }

  if (apps.store) {
    const store = apps.store;

    // first, every minute: sale prices must flip on time (PRICE_SCHEDULE_PLAN.md §2)
    await guarded('price-schedules', () => applyPriceSchedules(store));

    if (t.minute % 10 === 0) {
      await guarded('stalled-orders', () => checkStalledOrders(store));
    }

    if (t.minute % 10 === 5) {
      await guarded('referral-rewards', () => sweepReferralRewards(store));
    }

    if (t.minute % 10 === 7 && !closed) {
      await guarded('cart-reminders', () => sendCartReminders(store));
    }

    if (t.hour === REMINDER_HOUR_TEHRAN && !closed) {
      await guarded('reminders', async () => {
        if ((await getAppState(store.raw, 'reminders_done_day')) === t.day) return;
        const complete = await sendReminders(store);
        if (complete) await setAppState(store.raw, 'reminders_done_day', t.day);
      });
    }
  }

  // Monshi weekly digest: Saturdays 09:xx Tehran, once (day latch)
  if (apps.monshi && t.weekdayKey === 'sat' && t.hour === 9) {
    const monshi = apps.monshi;
    await guarded('weekly-digest', async () => {
      if ((await monshi.ctx.getSetting('digest_enabled')) !== '1') return;
      if ((await monshi.ctx.getState('last_digest_day')) === t.day) return;
      const { text, markup } = await buildDigest(monshi);
      await notifyAll(monshi, text, markup, 'reports');
      await monshi.ctx.setState('last_digest_day', t.day);
    });
  }

  // Monshi /faq_learn: one bounded step of the running job (at most one Gemini call), then tell the owner when it ends
  if (apps.monshi) {
    const monshi = apps.monshi;
    await guarded('faq-learn', async () => {
      const result = await runFaqLearnTick(monshi);
      if (result) await announceFaqLearn(monshi, result);
    });
  }

  if (apps.store) {
    const store = apps.store;
    // supplier orders (SUPPLIER_PLAN.md §7.6), then catalogs (§6), both before the broadcast, which keeps its reserve
    await guarded('supplier-orders', () => processSupplierWork(store));
    await guarded('supplier-sync', () => processSupplierSync(store, t.minute, now.getTime()));
    await guarded('broadcast', () => processBroadcastBatch(store, { reserve: 2 }));
  }
}
