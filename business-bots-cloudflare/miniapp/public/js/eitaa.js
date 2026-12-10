// Thin, defensive wrapper over window.Eitaa.WebApp (a near-copy of Telegram's WebApp). Every call is guarded so the
// page also works in a normal browser (previews, tests) and on older Eitaa versions that lack a method.

const WA = () => window.Eitaa?.WebApp ?? null;

function safe(fn) {
  try { return fn(); } catch { return undefined; }
}

export const inEitaa = () => !!WA()?.initData;
export const initData = () => safe(() => WA()?.initData) || '';
export const user = () => safe(() => WA()?.initDataUnsafe?.user) || null;

/** «p12» etc.: from initDataUnsafe.start_param, the tgWebAppStartParam GET param, or #start= (previews) */
export function startParam() {
  const fromSdk = safe(() => WA()?.initDataUnsafe?.start_param);
  if (fromSdk) return String(fromSdk);
  const q = new URLSearchParams(location.search).get('tgWebAppStartParam') || new URLSearchParams(location.search).get('startapp');
  if (q) return q;
  const h = new URLSearchParams(location.hash.slice(1));
  return h.get('tgWebAppStartParam') || h.get('start') || '';
}

/** 'light' | 'dark' — Eitaa's scheme when inside Eitaa, else the device preference (?theme= for previews) */
export function colorScheme() {
  const forced = new URLSearchParams(location.search).get('theme');
  if (forced === 'light' || forced === 'dark') return forced;
  const s = safe(() => WA()?.colorScheme);
  if (s === 'light' || s === 'dark') return s;
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function onEvent(name, cb) { safe(() => WA()?.onEvent?.(name, cb)); }

export function boot(colors) {
  const wa = WA();
  if (!wa) return;
  safe(() => wa.ready?.());
  safe(() => wa.expand?.());
  safe(() => wa.disableVerticalSwipes?.());
  setColors(colors);
}

export function setColors({ header, background }) {
  const wa = WA();
  if (!wa) return;
  safe(() => wa.setHeaderColor?.(header));
  safe(() => wa.setBackgroundColor?.(background));
  safe(() => wa.setBottomBarColor?.(background));
}

/** safe areas → CSS variables (Eitaa's values plus the CSS env() ones the stylesheet already adds) */
export function applySafeArea() {
  const wa = WA();
  const root = document.documentElement.style;
  const sa = safe(() => wa?.safeAreaInset) || {};
  const csa = safe(() => wa?.contentSafeAreaInset) || {};
  for (const k of ['top', 'bottom', 'left', 'right']) root.setProperty('--sa-' + k, (Number(sa[k]) || 0) + 'px');
  root.setProperty('--csa-top', (Number(csa.top) || 0) + 'px');
  root.setProperty('--csa-bottom', (Number(csa.bottom) || 0) + 'px');
}

export const backButton = {
  show(cb) {
    const b = WA()?.BackButton;
    if (!b) return;
    safe(() => { if (this._cb) b.offClick?.(this._cb); this._cb = cb; b.onClick?.(cb); b.show?.(); });
  },
  hide() {
    const b = WA()?.BackButton;
    if (!b) return;
    safe(() => { if (this._cb) b.offClick?.(this._cb); this._cb = null; b.hide?.(); });
  },
};

export const haptic = {
  tap: () => safe(() => WA()?.HapticFeedback?.impactOccurred?.('light')),
  select: () => safe(() => WA()?.HapticFeedback?.selectionChanged?.()),
  ok: () => safe(() => WA()?.HapticFeedback?.notificationOccurred?.('success')),
  warn: () => safe(() => WA()?.HapticFeedback?.notificationOccurred?.('warning')),
  error: () => safe(() => WA()?.HapticFeedback?.notificationOccurred?.('error')),
};

/** opens an eitaa.com link inside Eitaa when possible, else as a normal link */
export function openEitaa(url) {
  const wa = WA();
  if (wa?.openEitaaLink && safe(() => (wa.openEitaaLink(url), true))) return;
  if (wa?.openLink && safe(() => (wa.openLink(url), true))) return;
  window.open(url, '_blank', 'noopener');
}

export function confirmClose(on) {
  const wa = WA();
  safe(() => (on ? wa?.enableClosingConfirmation?.() : wa?.disableClosingConfirmation?.()));
}
