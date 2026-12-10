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

function initials(name) {
  const latin = name.match(/[A-Za-z][A-Za-z0-9+]*/g);
  if (latin) return latin.slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  return name.trim().slice(0, 1);
}

/** Latin names get their initials; others the brand mark */
const phInner = (name) => {
  const i = initials(name);
  return /^[A-Z0-9+]+$/.test(i) ? `<span>${esc(i)}</span>` : '<img class="mk" src="/miniapp/brand/logo.webp" alt="">';
};

function thumbHtml(p, cls) {
  const mark = /^[A-Z0-9+]+$/.test(initials(p.name)) ? '' : ' mark';
  if (p.photo) return `<div class="${cls} has-img"><img src="${esc(p.photo)}" alt="" loading="lazy" decoding="async" data-ph="${esc(p.name)}"></div>`;
  return `<div class="${cls} ph${mark}" aria-hidden="true">${phInner(p.name)}</div>`;
}

// a product photo that fails to load turns into the branded placeholder
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.ph) return;
  const box = img.parentElement;
  const name = img.dataset.ph;
  box.classList.remove('has-img');
  box.classList.add('ph');
  if (!/^[A-Z0-9+]+$/.test(initials(name))) box.classList.add('mark');
  box.innerHTML = phInner(name);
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
const lite = (navigator.deviceMemory && navigator.deviceMemory <= 2) || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) ||
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || new URLSearchParams(location.search).has('lite');
if (lite) root.classList.add('lite');

// ─── state & navigation ────────────────────────────────────────────────────
const S = {
  catalog: null,
  filter: 'all',
  query: '',
  stack: [{ v: 'home' }],
  checkout: null, // { product, card, acceptedText, acceptToken }
  upload: null, // { blob, url, name }
  result: null,
};
const current = () => S.stack[S.stack.length - 1];
const productById = (id) => S.catalog?.products.find((p) => p.id === Number(id));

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

function render(isBack) {
  const c = current();
  if (S.stack.length > 1) E.backButton.show(back);
  else E.backButton.hide();
  E.confirmClose(c.v === 'pay' && !!S.upload);
  const views = { home: viewHome, product: viewProduct, pay: viewPay, chat: viewChat, done: viewDone };
  const html = (views[c.v] ?? viewHome)(c);
  $app.innerHTML = `<div class="view${isBack ? ' back' : ''}">${html}</div>`;
  bind[c.v]?.(c);
  window.scrollTo(0, c.v === 'home' && isBack ? (S.homeScroll ?? 0) : 0);
}

// ─── header ────────────────────────────────────────────────────────────────
function topbar() {
  return `<header class="topbar glass">
    <img class="logo" src="/miniapp/brand/logo.webp" alt="" width="40" height="40">
    <div class="brand"><b>${esc(S.catalog?.store || 'مای آکادمی')}</b><small>فروشگاه اشتراک‌های هوش مصنوعی</small></div>
    <span class="spacer"></span>
    <button class="icon-btn" data-act="refresh" aria-label="تازه کردن فهرست">${ICON.refresh}</button>
  </header>`;
}

// ─── home ──────────────────────────────────────────────────────────────────
function skeleton() {
  const card = `<div class="card glass skeleton"><div class="thumb sk"></div><div class="body"><div class="sk sk-line" style="width:70%"></div><div class="sk sk-line" style="width:40%"></div><div class="sk sk-line" style="width:30%"></div></div></div>`;
  return `<div class="list">${card.repeat(5)}</div>`;
}

function greeting() {
  const u = E.user();
  const name = (u?.first_name || '').trim().slice(0, 24);
  return name ? `سلام ${esc(name)} <span class="wave">👋</span>` : 'سلام <span class="wave">👋</span> خوش آمدید';
}

function viewHome() {
  const c = S.catalog;
  const hero = `<section class="hero glass sheen">
      <h1>${greeting()}</h1>
      <p>اشتراک موردنظرتان را انتخاب کنید؛ پرداخت کارت‌به‌کارت و تحویل سریع.</p>
      <label class="search"><span class="sr">جستجو</span>${ICON.search}
        <input id="q" type="search" inputmode="search" autocomplete="off" placeholder="جستجو در محصولات…" value="${esc(S.query)}" enterkeyhint="search">
      </label>
    </section>`;
  if (S.loadError) {
    return topbar() + hero + `<section class="state glass"><div class="art bad">⚠️</div><h2>فهرست محصولات بارگذاری نشد</h2>
      <p>${esc(S.loadError)}</p><button class="btn blue" data-act="reload">${ICON.refresh} تلاش دوباره</button></section>`;
  }
  if (!c) return topbar() + hero + skeleton();

  const sale = c.products.some((p) => p.available && p.compareAt);
  const chips = [{ id: 'all', name: 'همه', n: c.products.length }]
    .concat(sale ? [{ id: 'sale', name: '🔥 تخفیف‌دار' }] : [])
    .concat(c.groups.map((g) => ({ id: 'g' + g.id, name: g.name, n: c.products.filter((p) => p.group === g.id).length })));
  const chipHtml = chips.length > 1 ? `<nav class="chips" aria-label="دسته‌بندی">${chips.map((ch) =>
    `<button class="chip" data-chip="${ch.id}" aria-pressed="${S.filter === ch.id}">${esc(ch.name)}${ch.n ? `<span class="n">${fa(ch.n)}</span>` : ''}</button>`).join('')}</nav>` : '';
  return topbar() + hero + chipHtml + `<div id="list">${listHtml()}</div>` + footer();
}

function filtered() {
  const c = S.catalog;
  let list = c.products;
  if (S.filter === 'sale') list = list.filter((p) => p.available && p.compareAt);
  else if (S.filter.startsWith('g')) list = list.filter((p) => p.group === Number(S.filter.slice(1)));
  const q = norm(S.query);
  if (q) {
    const groupName = (p) => c.groups.find((g) => g.id === p.group)?.name ?? '';
    list = list.filter((p) => norm(p.name + ' ' + (p.option ?? '') + ' ' + groupName(p)).includes(q));
  }
  return list;
}

function cardHtml(p) {
  const meta = [p.duration && `⏱ ${p.duration}`, p.warranty && `🛡 گارانتی ${p.warranty}`].filter(Boolean).join('  ·  ');
  const price = p.available
    ? `<span class="price">${fa(p.price)}<small>تومان</small></span>${p.compareAt ? `<span class="was">${fa(p.compareAt)}</span><span class="badge sale">٪${fa(p.discount)} تخفیف</span>` : ''}`
    : '<span class="badge off">ناموجود</span>';
  return `<button class="card glass${p.available ? '' : ' off'}" data-product="${p.id}" aria-label="${esc(p.name)}">
    ${thumbHtml(p, 'thumb')}
    <span class="body"><span class="name">${esc(p.name)}</span>${meta ? `<span class="meta">${esc(meta)}</span>` : ''}<span class="price-row">${price}</span></span>
    ${ICON.chev}
  </button>`;
}

function listHtml() {
  const c = S.catalog;
  if (!c.products.length) {
    return `<section class="state glass"><div class="art blue">📦</div><h2>فعلاً محصولی ثبت نشده</h2><p>به‌زودی محصولات جدید اضافه می‌شوند.</p></section>`;
  }
  const list = filtered();
  if (!list.length) {
    return `<section class="state glass"><div class="art blue">🔎</div><h2>چیزی پیدا نشد</h2><p>عبارت دیگری را امتحان کنید.</p>
      <button class="btn ghost" data-act="clear">نمایش همه‌ی محصولات</button></section>`;
  }
  let out = '';
  let lastGroup;
  let open = false;
  for (const p of list) {
    if (p.group !== lastGroup) {
      if (open) out += '</div>';
      const g = c.groups.find((x) => x.id === p.group);
      out += (g && S.filter === 'all' ? `<h2 class="section-title">${esc(g.name)}</h2>` : (open ? '<div style="height:12px"></div>' : '')) + '<div class="list">';
      open = true;
      lastGroup = p.group;
    }
    out += cardHtml(p);
  }
  return out + (open ? '</div>' : '');
}

function footer() {
  const s = S.catalog?.support;
  return `<p class="foot">${s ? `پرسشی دارید؟ <a href="https://eitaa.com/${esc(s)}" data-act="support">پیام به پشتیبانی</a> · ` : ''}مای آکادمی</p>`;
}

const bind = {};
bind.home = () => {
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
  if (!p) return topbar() + `<section class="state glass"><div class="art bad">🔎</div><h2>این محصول پیدا نشد</h2><p>ممکن است حذف شده باشد.</p><button class="btn ghost" data-act="home">بازگشت به فروشگاه</button></section>`;
  const tags = [
    p.duration && `<span class="tag">${ICON.clock} مدت: ${esc(p.duration)}</span>`,
    p.warranty && `<span class="tag">${ICON.shield} گارانتی: ${esc(p.warranty)}</span>`,
    p.available ? '<span class="badge ok">✓ موجود</span>' : '<span class="badge off">ناموجود</span>',
  ].filter(Boolean).join('');
  const priceBox = `<div class="price-box">
      <div><div class="label">${p.compareAt ? 'قیمت ویژه' : 'قیمت'}</div><div class="big">${fa(p.price)}<small>تومان</small></div></div>
      ${p.compareAt ? `<div style="text-align:end"><span class="badge sale">٪${fa(p.discount)} تخفیف</span><div class="was">${fa(p.compareAt)} تومان</div></div>` : ''}
    </div>`;
  const terms = p.terms
    ? `<section class="terms glass"><h2>📜 شرایط و توضیحات</h2><div class="rich">${p.terms}</div><div class="end" id="terms-end"></div></section>`
    : '';
  let actions;
  if (!p.available) {
    actions = `<p class="note" style="margin:0 0 10px">این محصول فعلاً ناموجود است؛ برای اطلاع از موجودی به پشتیبانی پیام بدهید.</p>
      ${S.catalog.support ? `<button class="btn ghost" data-act="support">${ICON.chat} پیام به پشتیبانی</button>` : ''}`;
  } else {
    actions = `${p.terms ? `<div class="read-hint" id="read-hint">👇 برای فعال شدن دکمه، شرایط را تا انتها بخوانید</div>` : ''}
      <div class="stack">
        <button class="btn gold sheen" id="agree" ${p.terms ? 'disabled' : ''}>${esc(AGREE_BUTTON)}</button>
        <button class="btn link" data-act="back">❌ انصراف</button>
      </div>`;
  }
  return `<div style="height:12px"></div>${thumbHtml(p, 'photo')}
    <section class="p-head glass"><h1>${esc(p.name)}</h1><div class="tags">${tags}</div>${priceBox}</section>
    ${terms}
    <div class="actionbar glass">${actions}</div>`;
}

bind.product = ({ id }) => {
  const p = productById(id);
  const btn = document.getElementById('agree');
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
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) { unlock(); io.disconnect(); } }, { rootMargin: '0px 0px -40px 0px' });
    io.observe(end);
  } else {
    unlock();
  }
};

async function agree(p, btn) {
  E.haptic.tap();
  const chatPath = () => go('chat', { id: p.id });
  if (!S.catalog.ordering || !E.initData()) return chatPath();
  btn.disabled = true;
  const label = btn.innerHTML;
  btn.innerHTML = '<span class="spin"></span> در حال آماده‌سازی پرداخت…';
  try {
    const r = await api('checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Eitaa-Init-Data': E.initData() },
      body: JSON.stringify({ productId: p.id }),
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
  return `<div class="steps" aria-label="مراحل">${names.map((t, i) =>
    `${i ? '<span class="bar"></span>' : ''}<span class="s${i + 1 === n ? ' on' : i + 1 < n ? ' done' : ''}"><i>${i + 1 < n ? '✓' : faDigits(i + 1)}</i>${t}</span>`).join('')}</div>`;
}

const groupCard = (n) => faDigits(toLatin(n).replace(/\D/g, '').replace(/(\d{4})(?=\d)/g, '$1 '));

function chatButton(p, label = '💬 پرداخت و پیگیری در چت پشتیبانی') {
  if (!S.catalog.support) return '';
  return `<button class="btn ghost" data-act="chat-buy" data-id="${p.id}">${esc(label)}</button>`;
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
          <button class="btn gold sheen" id="send">${ICON.upload} ارسال رسید</button>
          <button class="btn link" id="repick">انتخاب عکس دیگر</button>
        </div>
        <p class="err" id="up-err" role="alert" hidden></p>
      </section>`
    : `<div class="stack">
        <button class="btn gold sheen" id="pick">📤 ارسال رسید همین‌جا</button>
        ${S.catalog.support ? '<div class="or">یا</div>' + chatButton(p) : ''}
      </div>`;
  return `${steps(u ? 2 : 1)}
    <section class="amount glass sheen">
      <div class="label">مبلغ قابل پرداخت</div>
      <div class="big">${fa(co.product.price)}<small>تومان</small></div>
      <div class="for">بابت «<bdi>${esc(co.product.name)}</bdi>»</div>
    </section>
    <button class="bank" id="card" aria-label="کپی شماره کارت">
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
  btn.innerHTML = '<span class="spin"></span> در حال ارسال…';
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
    btn.innerHTML = ICON.upload + ' تلاش دوباره';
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
    <section class="amount glass sheen">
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
      ${s ? `<button class="btn gold sheen" data-act="chat-buy" data-id="${p.id}">${ICON.chat} ${word ? 'کپی و رفتن به چت پشتیبانی' : 'رفتن به چت پشتیبانی'}</button>`
        : word ? `<button class="btn gold" data-act="copy-word" data-id="${p.id}">${ICON.copy} کپی «${esc(word)}»</button>` : ''}
      <button class="btn link" data-act="back">بازگشت</button>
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
    <section class="state glass">
      <div class="done-art"><svg viewBox="0 0 104 104"><circle class="ring" cx="52" cy="52" r="48"/><path class="tick" d="M32 54l14 14 27-30"/></svg></div>
      <h2>رسید شما ارسال شد</h2>
      <p>رسید برای بررسی ارسال شد؛ پس از تأیید، اشتراک شما فعال می‌شود و نتیجه از طریق پشتیبانی به شما اطلاع داده می‌شود.</p>
      ${r ? `<div class="summary glass"><div><span>محصول</span><b><bdi>${esc(r.product.name)}</bdi></b></div><div><span>مبلغ</span><b>${fa(r.product.price)} تومان</b></div>${r.at ? `<div><span>زمان ارسال</span><b>${esc(r.at)}</b></div>` : ''}</div>` : ''}
      <div class="stack">
        ${s ? `<button class="btn gold sheen" data-act="support">${ICON.chat} برای پیگیری، یک پیام به پشتیبانی بدهید</button>
          <p class="note" style="margin:0">پیام شما لازم است تا بتوانیم در ایتا جوابتان را بدهیم.</p>` : ''}
        <button class="btn ghost" data-act="home">بازگشت به فروشگاه</button>
      </div>
    </section>`;
}

// ─── events ────────────────────────────────────────────────────────────────
$app.addEventListener('click', (e) => {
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
