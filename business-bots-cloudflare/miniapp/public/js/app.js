// Mai Academia — Eitaa mini app storefront. Vanilla ES module: catalog → product + terms → payment → receipt.
import * as E from './eitaa.js';

const API = '/miniapp/api/';
const AGREE_BUTTON = '✅ همه موارد بالا را خواندم و می‌پذیرم';
const MAX_UPLOAD = 5 * 1024 * 1024;
const $app = document.getElementById('app');

// ─── helpers ───────────────────────────────────────────────────────────────
const FA = '۰۱۲۳۴۵۶۷۸۹';
const faDigits = (s) => String(s).replace(/\d/g, (d) => FA[d]);
const fa = (n) => faDigits(Number(n).toLocaleString('en-US')).replace(/,/g, '٬');
const toLatin = (s) => String(s).replace(/[۰-۹]/g, (d) => FA.indexOf(d)).replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x0660);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const norm = (s) => String(s ?? '').toLowerCase().replace(/[ي]/g, 'ی').replace(/[ك]/g, 'ک').replace(/[‌‏‎\s]+/g, ' ').trim();

const ICON = {
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  chev: '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3 5 6v6c0 4.4 3 7.8 7 9 4-1.2 7-4.6 7-9V6z"/><path d="m9 12 2 2 4-4" stroke-linecap="round"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>',
  upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0-5 5m5-5 5 5"/><path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
  theme: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
};

/** The product's picture: its photo when it has one, else its brand icon on a glass tile (the store logo for «سایر»). */
function tileHtml(p, cls = '') {
  if (p.photo) return `<div class="thumb ${cls}"><img src="${esc(p.photo)}" alt="" loading="lazy" decoding="async" data-brand="${esc(p.brand || 'other')}" data-icon="${esc(p.icon || '')}"></div>`;
  return brandTile(p.brand, p.icon, cls);
}
const brandTile = (brand, icon, cls = '') => icon
  ? `<div class="tile b-${esc(brand || 'other')} ${cls}" aria-hidden="true"><img src="${esc(icon)}" alt=""></div>`
  : `<div class="tile mark b-other ${cls}" aria-hidden="true"><img src="/miniapp/brand/logo.webp" alt=""></div>`;

// a product photo that fails to load turns into its brand tile
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.brand) return;
  const box = img.parentElement;
  box.outerHTML = brandTile(img.dataset.brand, img.dataset.icon || null);
}, true);

let toastTimer;
function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;opacity:0;top:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(API + path, opts);
  } catch {
    throw new ApiError(navigator.onLine === false ? 'اتصال اینترنت برقرار نیست.' : 'ارتباط با سرور برقرار نشد؛ دوباره تلاش کنید.', 0);
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok || !body?.ok) throw new ApiError(body?.error || 'خطای غیرمنتظره‌ای رخ داد؛ دوباره تلاش کنید.', res.status);
  return body;
}

// ─── theme / device ────────────────────────────────────────────────────────
const root = document.documentElement;
function applyTheme() {
  const scheme = E.colorScheme();
  root.dataset.theme = scheme;
  const bg = scheme === 'light' ? '#f7f9ff' : '#070a15';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg);
  E.setColors({ header: bg, background: bg });
}
// glass quality: ?glass=full|lite forces it; otherwise lite only on ≤ 2 GB devices or with «reduce motion»
const glassParam = new URLSearchParams(location.search).get('glass');
const lite = glassParam === 'lite' || (glassParam !== 'full' && (
  (navigator.deviceMemory && navigator.deviceMemory <= 2) || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches));
if (lite) root.classList.add('lite');
// the SVG lens in backdrop-filter is Chromium-only (Eitaa's WebView is Chromium); others keep the blur-only glass
const chromium = /Chrome\/\d+/.test(navigator.userAgent) && !/Edg\/|OPR\//.test(navigator.userAgent) || !!navigator.userAgentData?.brands?.some((b) => /Chromium/.test(b.brand));
if (!lite && chromium) root.classList.add('refract');
// nothing animates while the app is in the background
document.addEventListener('visibilitychange', () => root.classList.toggle('paused', document.hidden));

/**
 * Background motion, made cheap. The aurora / wave drift is slow (a few px per second), but run at 60 fps it changes the
 * backdrop of every glass surface each frame, so the GPU re-blurs (and re-lenses) all of them all the time — that is
 * what made scrolling stutter and the background trail behind the page. The very same CSS animations are instead
 * sampled ~12 times a second (steps well under a pixel: the look and the motion are unchanged) and held while the page
 * or the sheet is scrolling, so a scroll only moves the glass, it does not also redraw the background.
 */
function driveBackground() {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || !document.getAnimations) return;
  const anims = document.getAnimations().filter((a) => a.effect?.target?.closest?.('.bg'));
  if (!anims.length) return;
  const base = anims.map((a) => { a.pause(); return Number(a.currentTime) || 0; });
  let elapsed = 0, last = performance.now(), lastScroll = -1e9, queued = false;
  addEventListener('scroll', () => { lastScroll = performance.now(); }, { passive: true, capture: true });
  const apply = () => { queued = false; anims.forEach((a, i) => { a.currentTime = base[i] + elapsed; }); };
  setInterval(() => {
    const now = performance.now();
    const dt = Math.min(now - last, 250);
    last = now;
    // hidden app (html.paused) or a scroll in progress: hold the frame; time spent there is skipped, so no jump after
    if (root.classList.contains('paused') || now - lastScroll < 180) return;
    elapsed += dt;
    if (!queued) { queued = true; requestAnimationFrame(apply); }
  }, 83);
}
driveBackground();

// ─── state & navigation ────────────────────────────────────────────────────
const S = {
  catalog: null,
  filter: 'all',
  query: '',
  stack: [{ v: 'home' }],
  warranty: null, // { productId, id|null } — the warranty option picked on a product page (null id = «بدون گارانتی»)
  checkout: null, // { product, card, acceptedText, acceptToken }
  upload: null, // { blob, url, name }
  result: null,
};
const current = () => S.stack[S.stack.length - 1];
const productById = (id) => S.catalog?.products.find((p) => p.id === Number(id));

// ─── warranty options ──────────────────────────────────────────────────────
/** the option currently chosen for p (null = «بدون گارانتی»): the picked one, else the recommended one, else none */
function warrantyOf(p) {
  const list = p.warranties ?? [];
  if (!list.length) return null;
  if (S.warranty && S.warranty.productId === p.id) {
    if (S.warranty.id === null) return null;
    const found = list.find((w) => w.id === S.warranty.id);
    if (found) return found;
  }
  return list.find((w) => w.recommended) ?? null;
}
const totalOf = (p) => warrantyOf(p)?.price ?? p.price;
const wDays = (d) => (d === 1 ? '۲۴ ساعت' : `${fa(d)} روز`);
const wTitle = (d) => `${wDays(d)} گارانتی`;
const wLine = (d) => `تعویض رایگان تا ${wDays(d)}`;
const WARRANTY_GUIDE = 'ℹ️ اگر اکانت در مدت گارانتی مشکل پیدا کند، رایگان عوض می‌شود.';
const buyLabel = (p) => (p.warranties?.length ? `خرید — ${fa(totalOf(p))} تومان` : AGREE_BUTTON);

function warrantyCards(p) {
  const sel = warrantyOf(p);
  const row = (key, title, line, price, on, rec) => `<button class="wopt glass press${on ? ' on' : ''}" role="radio" aria-checked="${on}" data-w="${key}">
      <i class="dot" aria-hidden="true"></i>
      <span class="wt"><b>${esc(title)}${rec ? ' <span class="badge sale">⭐ پیشنهادی</span>' : ''}</b><small>${esc(line)}</small></span>
      <span class="wp">${fa(price)}<small>تومان</small></span>
    </button>`;
  return `<section class="wopts" aria-label="انتخاب گارانتی"><div class="wh">🛡 گارانتی را انتخاب کنید</div>
    <div class="wlist" role="radiogroup">
      ${row('0', 'بدون گارانتی', 'بدون تعویض پس از تحویل', p.price, !sel, false)}
      ${p.warranties.map((w) => row(w.id, wTitle(w.days), wLine(w.days), w.price, sel?.id === w.id, w.recommended)).join('')}
    </div>
    <p class="wguide">${esc(WARRANTY_GUIDE)}</p></section>`;
}

/** the sub-options of a store group (one card on the list, the choice is made here) */
function optionChips(p) {
  const sibs = p.group != null ? S.catalog.products.filter((x) => x.group === p.group) : [];
  if (sibs.length < 2) return '';
  return `<section class="opts" aria-label="انتخاب نوع"><div class="wh">نوع / مدت را انتخاب کنید</div>
    <div class="orow" role="radiogroup">${sibs.map((x) => `<button class="opt${x.id === p.id ? ' on' : ''}${x.available ? '' : ' off'}" role="radio" aria-checked="${x.id === p.id}" data-opt="${x.id}">${esc(x.option || x.name)}${x.available ? '' : '<small>ناموجود</small>'}</button>`).join('')}</div></section>`;
}

/** re-renders the open product sheet in place (a sub-option was picked) */
function rerenderSheet() {
  const c = current();
  const body = $sheet.querySelector('.sheet-body');
  if (c.v !== 'product' || !body) return;
  body.innerHTML = viewProduct(c);
  bind.product(c);
  body.scrollTop = 0;
}

function go(v, params = {}) {
  S.stack.push({ v, ...params });
  history.pushState({ depth: S.stack.length }, '');
  render(false);
}

function back() {
  if (S.stack.length > 1) { E.haptic.select(); history.back(); }
}

// popstates caused by resetStack's history.go(): not the user's back key, so not a navigation.
// (A counter, not a capture listener + stopImmediatePropagation: on window, listeners run in registration order.)
let skipPops = 0;
window.addEventListener('popstate', () => {
  if (skipPops > 0) {
    skipPops--;
    if (!skipPops) history.replaceState({ depth: S.stack.length }, '');
    return;
  }
  if (S.stack.length > 1) {
    S.stack.pop();
    render(true);
  }
});

/**
 * Replaces the whole navigation with `stack` in one step, keeping the browser history the same length as the stack:
 * extra entries are dropped (their popstate is swallowed), missing ones pushed. Otherwise stale entries stay behind and
 * Android's back key needs extra presses that do nothing.
 */
function resetStack(stack, isBack) {
  const n = S.stack.length - stack.length;
  S.stack = stack;
  if (n > 0) {
    skipPops++;
    history.go(-n);
  } else {
    for (let i = n; i < 0; i++) history.pushState({ depth: stack.length + i + 1 }, '');
    history.replaceState({ depth: stack.length }, '');
  }
  render(isBack);
}

/** goes back to home in one step (after a receipt) */
const home = () => resetStack([{ v: 'home' }], true);

const $sheet = document.getElementById('sheet-root');

function render(isBack) {
  const c = current();
  if (S.stack.length > 1) E.backButton.show(back);
  else E.backButton.hide();
  E.confirmClose(c.v === 'pay' && !!S.upload);
  if (c.v === 'product') {
    // the product opens as a bottom sheet over the store
    if ($app.dataset.view !== 'home') renderMain({ v: 'home' }, true);
    openSheet(c);
    return;
  }
  closeSheet();
  renderMain(c, isBack);
}

function renderMain(c, isBack) {
  const views = { home: viewHome, pay: viewPay, chat: viewChat, done: viewDone };
  const html = (views[c.v] ?? viewHome)(c);
  $app.dataset.view = c.v;
  $app.innerHTML = `<div class="view${isBack ? ' back' : ''}">${html}</div>`;
  bind[c.v]?.(c);
  window.scrollTo(0, c.v === 'home' && isBack ? (S.homeScroll ?? 0) : 0);
}

function openSheet(c) {
  root.classList.add('sheet-open');
  $sheet.innerHTML = `<div class="sheet-wrap"><div class="scrim" data-act="back"></div>
    <section class="sheet glass" role="dialog" aria-modal="true" aria-label="جزئیات محصول"><div class="grab" aria-hidden="true"></div>
    <div class="sheet-body">${viewProduct(c)}</div></section></div>`;
  bind.product(c);
  dragToClose($sheet.querySelector('.sheet'));
}

function closeSheet() {
  const wrap = $sheet.firstElementChild;
  root.classList.remove('sheet-open');
  if (!wrap || wrap.classList.contains('closing')) return;
  wrap.classList.add('closing');
  wrap.querySelector('.sheet')?.classList.add('closing');
  setTimeout(() => { if (wrap.parentNode === $sheet) wrap.remove(); }, 300);
}

/** pull the sheet down by its handle: past 110 px it closes (back), otherwise it springs back */
function dragToClose(sheet) {
  const grab = sheet?.querySelector('.grab');
  if (!grab) return;
  let y0 = null;
  grab.addEventListener('pointerdown', (e) => { y0 = e.clientY; grab.setPointerCapture(e.pointerId); sheet.style.animation = 'none'; sheet.style.transition = 'none'; });
  grab.addEventListener('pointermove', (e) => { if (y0 !== null) sheet.style.transform = `translate3d(0, ${Math.max(0, e.clientY - y0)}px, 0)`; });
  const end = (e) => {
    if (y0 === null) return;
    const dy = e.clientY - y0;
    y0 = null;
    sheet.style.transition = 'transform .5s cubic-bezier(.34,1.56,.64,1)';
    if (dy > 110) { sheet.style.transform = 'translate3d(0, 105%, 0)'; back(); } else sheet.style.transform = '';
  };
  grab.addEventListener('pointerup', end);
  grab.addEventListener('pointercancel', end);
}

// ─── header ────────────────────────────────────────────────────────────────
function topbar() {
  return `<header class="topbar glass lens">
    <img class="logo" src="/miniapp/brand/logo.webp" alt="" width="40" height="40">
    <div class="brand"><b>${esc(S.catalog?.store || 'مای آکادمی')}</b><small>فروشگاه اشتراک‌های هوش مصنوعی</small></div>
    <span class="spacer"></span>
    <button class="icon-btn glass press" data-act="refresh" aria-label="تازه کردن فهرست">${ICON.refresh}</button>
  </header>`;
}

// ─── home ──────────────────────────────────────────────────────────────────
function skeleton() {
  const card = `<div class="card glass skeleton"><div class="sk tile-sk"></div><div class="body"><div class="sk sk-line" style="width:70%"></div><div class="sk sk-line" style="width:40%"></div><div class="sk sk-line" style="width:30%"></div></div></div>`;
  return `<div class="list">${card.repeat(5)}</div>`;
}

function greeting() {
  const u = E.user();
  const name = (u?.first_name || '').trim().slice(0, 24);
  return name ? `سلام ${esc(name)} <span class="wave">👋</span>` : 'سلام <span class="wave">👋</span> خوش آمدید';
}

function viewHome() {
  const c = S.catalog;
  const hero = `<section class="hero glass lens">
      <h1>${greeting()}</h1>
      <p>اشتراک موردنظرتان را انتخاب کنید؛ پرداخت کارت‌به‌کارت و تحویل سریع.</p>
      <label class="search glass"><span class="sr">جستجو</span>${ICON.search}
        <input id="q" type="search" inputmode="search" autocomplete="off" placeholder="جستجو در محصولات…" value="${esc(S.query)}" enterkeyhint="search">
      </label>
    </section>`;
  if (S.loadError) {
    return topbar() + hero + `<section class="state glass"><div class="art bad">⚠️</div><h2>فهرست محصولات بارگذاری نشد</h2>
      <p>${esc(S.loadError)}</p><button class="btn blue press" data-act="reload">${ICON.refresh}<span>تلاش دوباره</span></button></section>`;
  }
  if (!c) return topbar() + hero + skeleton();

  const sale = c.products.some((p) => p.available && p.compareAt);
  const cats = categories();
  const chips = [{ id: 'all', name: 'همه', n: c.products.length, html: '<span class="ci tile b-other"><img src="/miniapp/brand/logo.webp" alt="" style="width:100%;height:100%;border-radius:7px"></span>' }]
    .concat(sale ? [{ id: 'sale', name: '🔥 تخفیف‌دار' }] : [])
    .concat(cats.length > 1 ? cats.map((k) => ({ id: k.id, name: k.name, n: k.count, html: k.icon ? `<span class="ci tile b-${esc(k.brand)}"><img src="${esc(k.icon)}" alt=""></span>` : '' })) : []);
  const chipHtml = chips.length > 1 ? `<div class="chips-wrap"><nav class="chips glass lens" aria-label="دسته‌بندی"><span class="pill" aria-hidden="true"></span>${chips.map((ch) =>
    `<button class="chip" data-chip="${ch.id}" aria-pressed="${S.filter === ch.id}">${ch.html ?? ''}${esc(ch.name)}${ch.n ? `<span class="n">${fa(ch.n)}</span>` : ''}</button>`).join('')}</nav></div>` : '';
  return topbar() + hero + chipHtml + `<div id="list">${listHtml()}</div>` + footer();
}

/** catalog categories (brand or store group); older API responses without them fall back to the store groups */
function categories() {
  const c = S.catalog;
  if (c.categories) return c.categories;
  return c.groups.map((g) => ({ id: 'g' + g.id, name: g.name, brand: 'other', icon: null, count: c.products.filter((p) => p.group === g.id).length }));
}
const catOf = (p) => p.cat ?? (p.group != null ? 'g' + p.group : 'b-other');

function filtered() {
  const c = S.catalog;
  let list = c.products;
  if (S.filter === 'sale') list = list.filter((p) => p.available && p.compareAt);
  else if (S.filter !== 'all') list = list.filter((p) => catOf(p) === S.filter);
  const q = norm(S.query);
  if (q) {
    const catName = (p) => categories().find((k) => k.id === catOf(p))?.name ?? '';
    list = list.filter((p) => norm(p.name + ' ' + (p.option ?? '') + ' ' + catName(p)).includes(q));
  }
  return list;
}

function cardHtml(p) {
  const meta = [p.duration && `⏱ ${p.duration}`, p.warranties?.length ? '🛡 گارانتی اختیاری' : p.warranty && `🛡 گارانتی ${p.warranty}`].filter(Boolean).join('  ·  ');
  const price = p.available
    ? `<span class="price">${fa(p.price)}<small>تومان</small></span>${p.compareAt ? `<span class="was">${fa(p.compareAt)}</span><span class="badge sale">٪${fa(p.discount)} تخفیف</span>` : ''}`
    : '<span class="badge off">ناموجود</span>';
  // the wrapper carries the card's outer shadow (see .card-wrap in app.css)
  return `<div class="card-wrap${p.available ? '' : ' off'}"><button class="card glass lens press${p.available ? '' : ' off'}" data-product="${p.id}" aria-label="${esc(p.name)}">
    ${tileHtml(p)}
    <span class="body"><span class="name">${esc(p.name)}</span>${meta ? `<span class="meta">${esc(meta)}</span>` : ''}<span class="price-row">${price}</span></span>
    ${ICON.chev}
  </button></div>`;
}

/** one card for a whole store group: its sub-options are chosen on the product page */
function groupCardHtml(k, items) {
  const avail = items.filter((p) => p.available);
  const first = avail[0] ?? items[0];
  const min = avail.length ? Math.min(...avail.map((p) => p.price)) : 0;
  const price = avail.length
    ? `<span class="price"><small>از</small> ${fa(min)}<small>تومان</small></span>${avail.some((p) => p.compareAt) ? '<span class="badge sale">🔥 حراج</span>' : ''}`
    : '<span class="badge off">ناموجود</span>';
  return `<div class="card-wrap${avail.length ? '' : ' off'}"><button class="card glass lens press${avail.length ? '' : ' off'}" data-product="${first.id}" aria-label="${esc(k.name)}">
    ${brandTile(k.brand, k.icon)}
    <span class="body"><span class="name">${esc(k.name)}</span><span class="meta">${fa(items.length)} گزینه — نوع و مدت را انتخاب کنید</span><span class="price-row">${price}</span></span>
    ${ICON.chev}
  </button></div>`;
}

function listHtml() {
  const c = S.catalog;
  if (!c.products.length) {
    return `<section class="state glass"><div class="art blue">📦</div><h2>فعلاً محصولی ثبت نشده</h2><p>به‌زودی محصولات جدید اضافه می‌شوند.</p></section>`;
  }
  const list = filtered();
  if (!list.length) {
    return `<section class="state glass"><div class="art blue">🔎</div><h2>چیزی پیدا نشد</h2><p>عبارت دیگری را امتحان کنید.</p>
      <button class="btn ghost glass press" data-act="clear">نمایش همه‌ی محصولات</button></section>`;
  }
  // one section per category, in category order (products keep catalog order inside it)
  const cats = categories();
  const known = new Set(cats.map((k) => k.id));
  const sections = cats.map((k) => ({ k, items: list.filter((p) => catOf(p) === k.id) }))
    .concat([{ k: { id: '?', name: 'سایر', brand: 'other', icon: null }, items: list.filter((p) => !known.has(catOf(p))) }])
    .filter((x) => x.items.length);
  const head = sections.length > 1 || S.filter !== 'sale';
  // a store group with several options is ONE card (no section header: the card carries the group's name)
  const grouped = (k, items) => k.id.startsWith('g') && items.length > 1;
  return sections.map(({ k, items }) => grouped(k, items)
    ? `<div class="list gcard">${groupCardHtml(k, items)}</div>`
    : `${head ? `<h2 class="sec">${brandTile(k.brand, k.icon)}<span>${esc(k.name)}</span><span class="cnt glass">${fa(items.length)} محصول</span></h2>` : ''}
    <div class="list">${items.map(cardHtml).join('')}</div>`).join('');
}

function footer() {
  const s = S.catalog?.support;
  return `<p class="foot">${s ? `پرسشی دارید؟ <a href="https://eitaa.com/${esc(s)}" data-act="support">پیام به پشتیبانی</a> · ` : ''}مای آکادمی</p>`;
}

const bind = {};
/** moves the glass «selected» pill under the active chip (spring); `instant` on first paint */
function movePill(instant) {
  const nav = document.querySelector('.chips');
  const pill = nav?.querySelector('.pill');
  const on = nav?.querySelector('.chip[aria-pressed="true"]');
  if (!pill || !on) return;
  pill.classList.toggle('noanim', !!instant);
  pill.style.width = on.offsetWidth + 'px';
  pill.style.transform = `translateX(${on.offsetLeft - 5}px)`;
  pill.style.left = '5px';
  if (instant) requestAnimationFrame(() => pill.classList.remove('noanim'));
}

bind.home = () => {
  movePill(true);
  document.fonts?.ready.then(() => movePill(true));
  const q = document.getElementById('q');
  q?.addEventListener('input', () => {
    S.query = q.value;
    const l = document.getElementById('list');
    if (l && S.catalog) l.innerHTML = listHtml();
  });
  q?.addEventListener('keydown', (e) => { if (e.key === 'Enter') q.blur(); });
};

// ─── product ───────────────────────────────────────────────────────────────
function viewProduct({ id }) {
  const p = productById(id);
  if (!p) return `<section class="state glass"><div class="art bad">🔎</div><h2>این محصول پیدا نشد</h2><p>ممکن است حذف شده باشد.</p><button class="btn ghost glass press" data-act="home">بازگشت به فروشگاه</button></section>`;
  const cat = categories().find((k) => k.id === catOf(p));
  const tags = [
    p.duration && `<span class="tag glass">${ICON.clock}<span>مدت: ${esc(p.duration)}</span></span>`,
    !p.warranties?.length && p.warranty && `<span class="tag glass">${ICON.shield}<span>گارانتی: ${esc(p.warranty)}</span></span>`,
    p.available ? '<span class="badge ok">✓ موجود</span>' : '<span class="badge off">ناموجود</span>',
  ].filter(Boolean).join('');
  const hasW = p.available && p.warranties?.length > 0;
  // with a warranty option picked the total is that option's full price; the struck-through sale price belongs to «بدون گارانتی»
  const sale = p.compareAt && !warrantyOf(p);
  const priceBox = `<div class="price-box glass lens">
      <div><div class="label" id="pb-label">${sale ? 'قیمت ویژه' : hasW ? 'مبلغ قابل پرداخت' : 'قیمت'}</div><div class="big" id="pb-big">${fa(totalOf(p))}<small>تومان</small></div></div>
      <div style="text-align:end" id="pb-sale">${sale ? `<span class="badge sale">٪${fa(p.discount)} تخفیف</span><div class="was">${fa(p.compareAt)} تومان</div>` : ''}</div>
    </div>`;
  const terms = p.terms
    ? `<section class="terms glass"><h2>📜 شرایط و توضیحات</h2><div class="rich">${p.terms}</div><div class="end" id="terms-end"></div></section>`
    : '';
  let actions;
  if (!p.available) {
    actions = `<p class="note" style="margin:0 0 10px">این محصول فعلاً ناموجود است؛ برای اطلاع از موجودی به پشتیبانی پیام بدهید.</p>
      ${S.catalog.support ? `<button class="btn ghost glass press" data-act="support">${ICON.chat}<span>پیام به پشتیبانی</span></button>` : ''}`;
  } else {
    actions = `${p.terms ? `<div class="read-hint" id="read-hint">👇 برای فعال شدن دکمه، شرایط را تا انتها بخوانید</div>` : ''}
      <div class="stack">
        <button class="btn gold sheen press" id="agree" ${p.terms ? 'disabled' : ''}><span>${esc(buyLabel(p))}</span></button>
        <button class="btn link" data-act="back"><span>❌ انصراف</span></button>
      </div>`;
  }
  return `${p.photo ? `<img class="p-photo" src="${esc(p.photo)}" alt="">` : ''}
    <div class="p-hero">${p.photo ? brandTile(p.brand, p.icon) : tileHtml(p)}<div><h1>${esc(p.name)}</h1>${cat ? `<div class="cat">${esc(cat.name)}${p.number ? ' · شماره‌ی ' + faDigits(p.number) + ' در منو' : ''}</div>` : ''}</div></div>
    ${optionChips(p)}
    <div class="tags">${tags}</div>
    ${priceBox}
    ${hasW ? warrantyCards(p) : ''}
    ${terms}
    <div class="actionbar glass">${actions}</div>`;
}

bind.product = ({ id }) => {
  const p = productById(id);
  const btn = document.getElementById('agree');
  // sub-option chips (store group): switch the open product in place
  document.querySelectorAll('[data-opt]').forEach((b) => b.addEventListener('click', () => {
    const next = Number(b.dataset.opt);
    if (!p || next === p.id) return;
    E.haptic.select();
    current().id = next;
    rerenderSheet();
  }));
  // warranty cards: radio behaviour, price box and buy button follow
  document.querySelectorAll('[data-w]').forEach((b) => b.addEventListener('click', () => {
    if (!p) return;
    const key = Number(b.dataset.w);
    S.warranty = { productId: p.id, id: key === 0 ? null : key };
    E.haptic.select();
    document.querySelectorAll('[data-w]').forEach((x) => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-checked', String(on)); });
    const sale = p.compareAt && !warrantyOf(p);
    document.getElementById('pb-big').innerHTML = `${fa(totalOf(p))}<small>تومان</small>`;
    document.getElementById('pb-label').textContent = sale ? 'قیمت ویژه' : 'مبلغ قابل پرداخت';
    document.getElementById('pb-sale').innerHTML = sale ? `<span class="badge sale">٪${fa(p.discount)} تخفیف</span><div class="was">${fa(p.compareAt)} تومان</div>` : '';
    const label = btn?.querySelector('span');
    if (label) label.textContent = buyLabel(p);
  }));
  if (!p || !btn) return;
  btn.addEventListener('click', () => agree(p, btn));
  const end = document.getElementById('terms-end');
  if (!end) return;
  const unlock = () => {
    if (!btn.disabled) return;
    btn.disabled = false;
    const h = document.getElementById('read-hint');
    if (h) { h.textContent = '✓ شرایط را خواندید'; h.classList.add('done'); }
    E.haptic.tap();
  };
  if (!('IntersectionObserver' in window)) return unlock();
  // the terms count as read once their end shows above the sticky action bar; observed after the sheet has settled
  setTimeout(() => {
    if (!end.isConnected) return;
    const bar = document.querySelector('.actionbar');
    const io = new IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) { unlock(); io.disconnect(); } },
      { rootMargin: `0px 0px -${(bar?.offsetHeight ?? 0) + 12}px 0px` });
    io.observe(end);
  }, 650);
};

async function agree(p, btn) {
  E.haptic.tap();
  const chatPath = () => go('chat', { id: p.id });
  if (!S.catalog.ordering || !E.initData()) return chatPath();
  btn.disabled = true;
  const label = btn.innerHTML;
  btn.innerHTML = '<span class="spin"></span><span>در حال آماده‌سازی پرداخت…</span>';
  try {
    const r = await api('checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Eitaa-Init-Data': E.initData() },
      body: JSON.stringify({ productId: p.id, warrantyId: warrantyOf(p)?.id ?? null }),
    });
    S.checkout = r;
    S.upload = null;
    E.haptic.ok();
    go('pay', { id: p.id });
  } catch (err) {
    E.haptic.error();
    if (err.status === 503 && S.catalog.support) return chatPath();
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
}

// ─── payment ───────────────────────────────────────────────────────────────
function steps(n) {
  const names = ['پرداخت', 'ارسال رسید', 'تأیید'];
  return `<div class="steps glass" aria-label="مراحل">${names.map((t, i) =>
    `${i ? '<span class="bar"></span>' : ''}<span class="s${i + 1 === n ? ' on' : i + 1 < n ? ' done' : ''}"><i>${i + 1 < n ? '✓' : faDigits(i + 1)}</i>${t}</span>`).join('')}</div>`;
}

const groupCard = (n) => faDigits(toLatin(n).replace(/\D/g, '').replace(/(\d{4})(?=\d)/g, '$1 '));

function chatButton(p, label = '💬 پرداخت و پیگیری در چت پشتیبانی') {
  if (!S.catalog.support) return '';
  return `<button class="btn ghost glass press" data-act="chat-buy" data-id="${p.id}"><span>${esc(label)}</span></button>`;
}

function viewPay({ id }) {
  const p = productById(id);
  const co = S.checkout;
  if (!p || !co || co.product.id !== p.id) return viewChat({ id });
  const u = S.upload;
  const uploadBox = u
    ? `<section class="upload glass">
        <div class="preview"><img src="${esc(u.url)}" alt="پیش‌نمایش رسید"><div class="info"><b>رسید پرداخت</b>${esc(u.size)}</div></div>
        <div class="progress" id="prog" hidden><i></i></div>
        <div class="stack">
          <button class="btn gold sheen press" id="send">${ICON.upload}<span>ارسال رسید</span></button>
          <button class="btn link" id="repick"><span>انتخاب عکس دیگر</span></button>
        </div>
        <p class="err" id="up-err" role="alert" hidden></p>
      </section>`
    : `<div class="stack">
        <button class="btn gold sheen press" id="pick"><span>📤 ارسال رسید همین‌جا</span></button>
        ${S.catalog.support ? '<div class="or">یا</div>' + chatButton(p) : ''}
      </div>`;
  return `${steps(u ? 2 : 1)}
    <section class="amount glass lens">
      <div class="label">مبلغ قابل پرداخت</div>
      <div class="big">${fa(co.product.price)}<small>تومان</small></div>
      <div class="for">بابت «<bdi>${esc(co.product.name)}</bdi>»${co.product.warrantyDays ? ` · 🛡 ${esc(wTitle(co.product.warrantyDays))}` : ''}</div>
    </section>
    <button class="bank glass lens press" id="card" aria-label="کپی شماره کارت">
      <span class="row"><span class="chip-ic"></span><span class="brand-s"><img src="/miniapp/brand/logo.webp" alt="">مای آکادمی</span></span>
      <span class="num">${groupCard(co.card.number)}</span>
      <span class="row"><span class="holder">${co.card.holder ? 'به نام ' + esc(co.card.holder) : ''}</span><span class="copy">${ICON.copy}<span id="copy-l">کپی شماره کارت</span></span></span>
    </button>
    <section class="howto glass"><h2>مراحل پرداخت</h2><ol>
      <li>مبلغ بالا را به این کارت واریز کنید (برای کپی، روی کارت بزنید).</li>
      <li>از رسید پرداخت عکس یا اسکرین‌شات بگیرید.</li>
      <li>رسید را همین‌جا بفرستید؛ پس از بررسی، اشتراک شما فعال می‌شود.</li>
    </ol></section>
    <input type="file" id="file" accept="image/jpeg,image/png,image/webp,image/*" hidden>
    ${uploadBox}
    <p class="note">شرایط را ${esc(co.acceptedText)} پذیرفتید.</p>`;
}

bind.pay = ({ id }) => {
  const p = productById(id);
  const co = S.checkout;
  // viewPay fell back to the chat path (no checkout for this product): nothing of the pay view to bind
  if (!p || !co || co.product.id !== p.id) return;
  const card = document.getElementById('card');
  card?.addEventListener('click', async () => {
    const ok = await copyText(toLatin(co.card.number).replace(/\D/g, ''));
    if (ok) {
      E.haptic.ok();
      card.classList.add('copied');
      document.getElementById('copy-l').textContent = 'کپی شد ✓';
      toast('شماره کارت کپی شد ✓');
      setTimeout(() => { card.classList.remove('copied'); const l = document.getElementById('copy-l'); if (l) l.textContent = 'کپی شماره کارت'; }, 2200);
    } else {
      toast('کپی نشد؛ شماره را دستی یادداشت کنید.');
    }
  });
  const file = document.getElementById('file');
  const pick = () => { E.haptic.tap(); file.value = ''; file.click(); };
  document.getElementById('pick')?.addEventListener('click', pick);
  document.getElementById('repick')?.addEventListener('click', pick);
  file.addEventListener('change', () => onPicked(file.files?.[0]));
  document.getElementById('send')?.addEventListener('click', () => sendReceipt(p));
};

const sizeText = (b) => (b >= 1024 * 1024 ? fa((b / 1024 / 1024).toFixed(1)).replace('.', '٫') + ' مگابایت' : fa(Math.max(1, Math.round(b / 1024))) + ' کیلوبایت');

/** large photos are scaled to ≤ 1600 px JPEG: faster on slow networks, and always a format Telegram accepts */
async function shrink(file) {
  if (file.size < 600 * 1024 && /^image\/(jpeg|png)$/.test(file.type)) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.86));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

async function onPicked(f) {
  if (!f) return;
  if (!/^image\//.test(f.type) && f.type) { E.haptic.error(); toast('فقط عکس قابل ارسال است.'); return; }
  const blob = await shrink(f);
  if (blob.size > MAX_UPLOAD) { E.haptic.error(); toast('حجم عکس بیشتر از ۵ مگابایت است.'); return; }
  if (S.upload?.url) URL.revokeObjectURL(S.upload.url);
  S.upload = { blob, url: URL.createObjectURL(blob), size: sizeText(blob.size) };
  render(false);
  document.getElementById('send')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function sendReceipt(p) {
  const co = S.checkout;
  const u = S.upload;
  if (!co || !u) return;
  const btn = document.getElementById('send');
  const repick = document.getElementById('repick');
  const prog = document.getElementById('prog');
  const err = document.getElementById('up-err');
  E.haptic.tap();
  btn.disabled = true;
  repick.disabled = true;
  btn.innerHTML = '<span class="spin"></span><span>در حال ارسال…</span>';
  err.hidden = true;
  prog.hidden = false;
  const bar = prog.firstElementChild;
  const form = new FormData();
  form.append('productId', String(p.id));
  form.append('acceptToken', co.acceptToken);
  form.append('acceptedAt', co.acceptedAt);
  form.append('photo', u.blob, 'receipt.' + (u.blob.type === 'image/png' ? 'png' : u.blob.type === 'image/webp' ? 'webp' : 'jpg'));
  const xhr = new XMLHttpRequest();
  xhr.open('POST', API + 'receipt');
  xhr.setRequestHeader('X-Eitaa-Init-Data', E.initData());
  xhr.timeout = 90000;
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) bar.style.width = Math.round((e.loaded / e.total) * 92) + '%'; };
  const fail = (msg) => {
    E.haptic.error();
    btn.disabled = false;
    repick.disabled = false;
    btn.innerHTML = ICON.upload + '<span>تلاش دوباره</span>';
    prog.hidden = true;
    bar.style.width = '0';
    err.textContent = msg;
    err.hidden = false;
  };
  xhr.onload = () => {
    let body = null;
    try { body = JSON.parse(xhr.responseText); } catch { body = null; }
    if (xhr.status !== 200 || !body?.ok) return fail(body?.error || 'ارسال رسید ناموفق بود؛ دوباره تلاش کنید.');
    bar.style.width = '100%';
    E.haptic.ok();
    S.result = { product: co.product, at: body.receivedText };
    if (S.upload?.url) URL.revokeObjectURL(S.upload.url);
    S.upload = null;
    S.checkout = null;
    resetStack([{ v: 'home' }, { v: 'done', id: p.id }], false);
  };
  xhr.onerror = () => fail(navigator.onLine === false ? 'اتصال اینترنت قطع است؛ پس از وصل شدن دوباره بفرستید.' : 'ارسال رسید ناموفق بود؛ دوباره تلاش کنید.');
  xhr.ontimeout = () => fail('ارسال بیش از حد طول کشید؛ دوباره تلاش کنید.');
  xhr.send(form);
}

// ─── chat path ─────────────────────────────────────────────────────────────
function viewChat({ id }) {
  const p = productById(id);
  if (!p) return viewProduct({ id });
  const word = p.number ? 'خرید ' + faDigits(p.number) : null;
  const s = S.catalog.support;
  const outside = S.catalog.ordering && !E.initData();
  return `${steps(1)}
    <section class="amount glass lens">
      <div class="label">مبلغ</div>
      <div class="big">${fa(p.price)}<small>تومان</small></div>
      <div class="for">بابت «<bdi>${esc(p.name)}</bdi>»</div>
    </section>
    ${outside ? '<p class="note" style="margin:0 0 12px">برای پرداخت داخل برنامک، آن را از داخل ایتا باز کنید؛ یا از راه چت پشتیبانی خرید کنید.</p>' : ''}
    <section class="howto glass"><h2>خرید از راه چت پشتیبانی</h2><ol>
      ${word ? `<li>عبارت <span class="code-pill">${esc(word)}</span> را کپی کنید (دکمه‌ی پایین خودش کپی می‌کند).</li>` : ''}
      <li>${s ? 'در چت پشتیبانی بفرستید؛' : 'به پشتیبانی در ایتا بفرستید؛'} مبلغ و شماره کارت برایتان ارسال می‌شود.</li>
      <li>پس از پرداخت، عکس رسید را همان‌جا بفرستید.</li>
    </ol></section>
    <div class="stack">
      ${s ? `<button class="btn gold sheen press" data-act="chat-buy" data-id="${p.id}">${ICON.chat}<span>${word ? 'کپی و رفتن به چت پشتیبانی' : 'رفتن به چت پشتیبانی'}</span></button>`
        : word ? `<button class="btn gold press" data-act="copy-word" data-id="${p.id}">${ICON.copy}<span>کپی «${esc(word)}»</span></button>` : ''}
      <button class="btn link" data-act="back"><span>بازگشت</span></button>
    </div>`;
}

async function chatBuy(p) {
  E.haptic.tap();
  if (p.number) {
    const ok = await copyText('خرید ' + p.number);
    toast(ok ? `«خرید ${faDigits(p.number)}» کپی شد؛ در چت بفرستید` : `در چت بنویسید: خرید ${faDigits(p.number)}`);
  }
  if (S.catalog.support) setTimeout(() => E.openEitaa('https://eitaa.com/' + S.catalog.support), p.number ? 700 : 0);
}

// ─── done ──────────────────────────────────────────────────────────────────
function viewDone() {
  const r = S.result;
  const s = S.catalog?.support;
  return `<div style="height:20px"></div>${steps(3)}
    <section class="state glass lens">
      <div class="done-art"><svg viewBox="0 0 104 104"><circle class="ring" cx="52" cy="52" r="48"/><path class="tick" d="M32 54l14 14 27-30"/></svg></div>
      <h2>رسید شما ارسال شد</h2>
      <p>رسید برای بررسی ارسال شد؛ پس از تأیید، اشتراک شما فعال می‌شود و نتیجه از طریق پشتیبانی به شما اطلاع داده می‌شود.</p>
      ${r ? `<div class="summary glass"><div><span>محصول</span><b><bdi>${esc(r.product.name)}</bdi></b></div><div><span>مبلغ</span><b>${fa(r.product.price)} تومان</b></div>${r.at ? `<div><span>زمان ارسال</span><b>${esc(r.at)}</b></div>` : ''}</div>` : ''}
      <div class="stack">
        ${s ? `<button class="btn gold sheen press" data-act="support">${ICON.chat}<span>برای پیگیری، یک پیام به پشتیبانی بدهید</span></button>
          <p class="note" style="margin:0">پیام شما لازم است تا بتوانیم در ایتا جوابتان را بدهیم.</p>` : ''}
        <button class="btn ghost glass press" data-act="home"><span>بازگشت به فروشگاه</span></button>
      </div>
    </section>`;
}

// ─── events ────────────────────────────────────────────────────────────────
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-product],[data-chip],[data-act]');
  if (!t) return;
  if (t.dataset.product) {
    E.haptic.tap();
    S.homeScroll = window.scrollY;
    go('product', { id: Number(t.dataset.product) });
    return;
  }
  if (t.dataset.chip) {
    if (S.filter === t.dataset.chip) return;
    S.filter = t.dataset.chip;
    E.haptic.select();
    document.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', String(c.dataset.chip === S.filter)));
    movePill(false);
    t.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    const l = document.getElementById('list');
    if (l) l.innerHTML = listHtml();
    return;
  }
  const act = t.dataset.act;
  if (act === 'support') {
    e.preventDefault();
    E.haptic.tap();
    if (S.catalog?.support) E.openEitaa('https://eitaa.com/' + S.catalog.support);
  } else if (act === 'chat-buy' || act === 'copy-word') {
    const p = productById(t.dataset.id);
    if (p && act === 'chat-buy') chatBuy(p);
    else if (p) copyText('خرید ' + p.number).then((ok) => toast(ok ? 'کپی شد ✓' : 'کپی نشد'));
  } else if (act === 'back') {
    back();
  } else if (act === 'home') {
    home();
  } else if (act === 'clear') {
    S.query = '';
    S.filter = 'all';
    render(false);
  } else if (act === 'refresh' || act === 'reload') {
    E.haptic.tap();
    load(true);
  }
});

// press feedback: spring scale + a highlight under the finger
let pressed = null;
/** a product card scales together with its shadow wrapper (.card-wrap), so the wrapper takes the press too */
const pressTargets = (el) => (el.parentElement?.classList.contains('card-wrap') ? [el, el.parentElement] : [el]);
const release = () => { if (pressed) for (const t of pressTargets(pressed)) t.classList.remove('pressing'); pressed = null; };
document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('.press');
  if (!el || el.disabled) return;
  const r = el.getBoundingClientRect();
  el.style.setProperty('--px', (e.clientX - r.left) + 'px');
  el.style.setProperty('--py', (e.clientY - r.top) + 'px');
  release();
  pressed = el;
  for (const t of pressTargets(el)) t.classList.add('pressing');
}, { passive: true });
for (const ev of ['pointerup', 'pointercancel', 'pointerleave', 'scroll']) window.addEventListener(ev, release, { passive: true, capture: ev === 'scroll' });
window.addEventListener('resize', () => movePill(true));

// ─── boot ──────────────────────────────────────────────────────────────────
async function load(manual) {
  S.loadError = null;
  if (!S.catalog || manual) {
    if (current().v === 'home' && !S.catalog) render(false);
  }
  try {
    const c = await api('catalog' + (manual ? '?t=' + Date.now() : ''));
    S.catalog = c;
    if (manual) toast('فهرست به‌روز شد ✓');
  } catch (err) {
    if (!S.catalog) S.loadError = err.message;
    else toast(err.message);
  }
  if (current().v === 'home') render(false);
  else if (manual) render(false);
}

function offlineBanner() {
  const b = document.getElementById('offline');
  const set = () => b.classList.toggle('show', navigator.onLine === false);
  window.addEventListener('online', () => { set(); if (S.loadError) load(false); });
  window.addEventListener('offline', set);
  set();
}

async function start() {
  applyTheme();
  E.boot({ header: root.dataset.theme === 'light' ? '#f7f9ff' : '#070a15', background: root.dataset.theme === 'light' ? '#f7f9ff' : '#070a15' });
  E.applySafeArea();
  E.onEvent('themeChanged', applyTheme);
  E.onEvent('safeAreaChanged', E.applySafeArea);
  E.onEvent('contentSafeAreaChanged', E.applySafeArea);
  window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', applyTheme);
  offlineBanner();
  history.replaceState({ depth: 1 }, '');
  render(false);
  await load(false);
  // deep link: p12 → product 12
  const m = /^p(\d+)$/.exec(E.startParam());
  if (m && productById(m[1])) go('product', { id: Number(m[1]) });
}

start();
