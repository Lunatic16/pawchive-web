// pawchive-web front-end. Vanilla ES module, no build step, no innerHTML anywhere:
// every node is built with h() and untrusted post HTML goes through an allow-list rebuilder.

const $ = (s, r = document) => r.querySelector(s);

/** Tiny DOM builder. Strings become text nodes (never HTML). */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;            // CSSOM: allowed under style-src 'self' (setAttribute would be blocked)
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

// replaceChildren(null) would render the text "null"; filter first
function setKids(el, ...kids) { el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false)); }

const state = { cfg: null, jobs: [], sel: new Map(), token: 0, lastBytes: new Map(), speeds: new Map(), seenStatus: new Map(), favWatch: null, drawWatch: null };

// ---------------------------------------------------------------- helpers
const fmtSize = (n) => {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(1) : n} ${u[i]}`;
};
const fmtDate = (s) => (s ? String(s).slice(0, 10) : '');
// timestamps arrive as ISO strings or epoch seconds/millis depending on the endpoint
const fmtWhen = (v) => {
  if (v == null || v === '') return '';
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v > 1e12 ? v : v * 1000).toISOString().slice(0, 10);
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : String(v).slice(0, 10);
};
const enc = encodeURIComponent;
// Creator images come from the main site (icons/banners) via same-origin proxies;
// they 404 when a creator has none, and the letter fallback stays visible.
const creatorIconSrc = (c) => `/api/icon/${enc(c.service)}/${enc(c.id)}`;
const creatorBannerSrc = (c) => `/api/banner/${enc(c.service)}/${enc(c.id)}`;
function avatarEl(c, lg = false) {
  const img = h('img', { src: creatorIconSrc(c), loading: 'lazy', alt: '' });
  img.addEventListener('error', () => img.remove());
  return h('div', { class: `avatar${lg ? ' lg' : ''}` },
    h('span', { class: 'letter' }, String(c.name || c.id).trim().slice(0, 1).toUpperCase()), img);
}
function bannerEl(c, host) {
  const img = h('img', { class: 'banner', src: creatorBannerSrc(c), loading: 'lazy', alt: '' });
  img.addEventListener('error', () => img.remove());
  host.append(img);
}

const postKey = (s, c, id) => `${s}/${c}/${id}`;
// mirror of the server's favKey(): identifies a favourite post as service/user/id
const favKeyOf = (p) => (p && p.id != null && p.service != null && (p.user ?? p.creator) != null ? `${p.service}/${p.user ?? p.creator}/${p.id}` : p?.id != null ? String(p.id) : null);
const fmtInterval = (s) => (s >= 3600 && s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);
const FAV_INTERVALS = [60, 300, 900, 1800, 3600, 21600, 86400];
const newSummary = (s) => [[s.newCreatorIds?.length, 'creator'], [s.newIds?.length, 'post']]
  .filter(([n]) => n).map(([n, w]) => `${n} new ${w}${n === 1 ? '' : 's'}`).join(', ');

async function api(path, opts = {}) {
  const init = { ...opts };
  if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers = { 'Content-Type': 'application/json' }; }
  const r = await fetch(path, init);
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
}

function toast(msg, kind = '') {
  const t = h('div', { class: `toast ${kind}` }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 7000 : 3500);
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
const loading = (msg = 'Loading…') => h('div', { class: 'muted' }, h('span', { class: 'spinner' }), ' ', msg);

function errorPanel(e, hint) {
  return h('div', { class: 'notice err' },
    h('strong', null, 'Something went wrong: '), e.message || String(e),
    hint ? h('div', { class: 'muted', style: 'margin-top:6px' }, hint) : null,
    h('div', { style: 'margin-top:8px' }, h('a', { href: '#/api' }, 'Check API endpoints →')));
}

/** Mirror of the server's /f/ route builder: upstream path -> same-origin proxy path. */
function fileRoute(p) {
  if (typeof p !== 'string') return null;
  const segs = p.split('/').filter(Boolean);
  if (segs[0] === 'data') segs.shift();
  if (!segs.length || segs.some((s) => s === '.' || s === '..' || s.includes('\\'))) return null;
  return '/f/' + segs.map(enc).join('/');
}

function safeHref(raw) {
  try {
    const u = new URL(String(raw), 'https://invalid.local/');
    if (u.hostname === 'invalid.local') return null; // relative links are not meaningful here
    return ['http:', 'https:', 'mailto:'].includes(u.protocol) ? u.href : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- sanitiser
const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'NOSCRIPT', 'TEMPLATE', 'FORM', 'INPUT', 'BUTTON', 'SVG', 'MATH', 'LINK', 'META', 'BASE', 'TEXTAREA', 'SELECT', 'VIDEO', 'AUDIO', 'SOURCE', 'CANVAS', 'FRAME', 'FRAMESET', 'APPLET']);
const KEEP = new Set(['P', 'BR', 'A', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'IMG', 'HR', 'PRE', 'CODE', 'SPAN', 'DIV', 'FIGURE', 'FIGCAPTION', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'SUB', 'SUP', 'SMALL']);

function imageSrc(raw) {
  try {
    const u = new URL(String(raw), location.origin);
    const filesHost = state.cfg?.filesBase ? new URL(state.cfg.filesBase).host : null;
    const ours = u.origin === location.origin || u.host === filesHost;
    if (ours && u.pathname.startsWith('/data/')) return fileRoute(decodeURIComponent(u.pathname));
    if (u.origin === location.origin && u.pathname.startsWith('/f/')) return u.pathname;
  } catch { /* fall through */ }
  return null;
}

/** Rebuild untrusted post HTML from an allow-list; nothing from the source is ever cloned. */
export function sanitize(html) {
  const doc = new DOMParser().parseFromString(String(html), 'text/html'); // inert document: no script runs, no loads
  const out = document.createDocumentFragment();
  const walk = (src, dst) => {
    for (const n of src.childNodes) {
      if (n.nodeType === 3) { dst.append(document.createTextNode(n.nodeValue)); continue; }
      if (n.nodeType !== 1) continue;
      const tag = n.tagName.toUpperCase();
      if (DROP.has(tag)) continue;
      if (!KEEP.has(tag)) { walk(n, dst); continue; }
      const el = document.createElement(tag.toLowerCase());
      if (tag === 'A') {
        const href = safeHref(n.getAttribute('href'));
        if (href) { el.setAttribute('href', href); el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer nofollow'); }
      } else if (tag === 'IMG') {
        const src2 = imageSrc(n.getAttribute('src'));
        if (!src2) {
          const ext = safeHref(n.getAttribute('src'));
          dst.append(ext ? h('a', { href: ext, target: '_blank', rel: 'noopener noreferrer nofollow' }, '[external image]') : document.createTextNode('[image]'));
          continue;
        }
        el.setAttribute('src', src2); el.setAttribute('loading', 'lazy'); el.setAttribute('alt', n.getAttribute('alt') || ''); el.className = 'inline-img';
        dst.append(el); continue;
      }
      walk(n, el);
      dst.append(el);
    }
  };
  walk(doc.body, out);
  return out;
}

// ---------------------------------------------------------------- lightbox
function openLightbox(items, start = 0) {
  let i = start;
  const img = h('img', { alt: '' });
  const name = h('span', { class: 'nm' });
  const count = h('span', null);
  const dl = h('a', { class: 'btn small', href: '#' }, '⇩ Download');
  const orig = h('a', { class: 'btn small ghost', href: '#', target: '_blank', rel: 'noopener' }, 'Open');
  // some posts have only a preview archived: show that when the original is missing
  img.addEventListener('error', () => { const t = items[i].thumb; if (t && img.getAttribute('src') !== t) img.src = t; });
  const show = (n) => {
    i = (n + items.length) % items.length;
    const it = items[i];
    img.src = it.src; name.textContent = it.name; count.textContent = `${i + 1} / ${items.length}`;
    dl.href = it.download || it.src; orig.href = it.src;
  };
  const close = () => { document.removeEventListener('keydown', key); lb.remove(); };
  const key = (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight') show(i + 1);
    else if (e.key === 'ArrowLeft') show(i - 1);
  };
  const lb = h('div', { class: 'lb', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Image viewer' },
    h('div', { class: 'lb-bar' }, name, count, dl, orig, h('button', { class: 'btn small', type: 'button', onclick: close, 'aria-label': 'Close' }, '✕')),
    h('div', { class: 'lb-stage', onclick: (e) => { if (e.target === e.currentTarget) close(); } }, img,
      items.length > 1 ? h('button', { class: 'btn lb-nav prev', type: 'button', 'aria-label': 'Previous', onclick: () => show(i - 1) }, '‹') : null,
      items.length > 1 ? h('button', { class: 'btn lb-nav next', type: 'button', 'aria-label': 'Next', onclick: () => show(i + 1) }, '›') : null));
  document.addEventListener('keydown', key);
  document.body.append(lb);
  show(i);
}

// ---------------------------------------------------------------- selection bar
function renderSelBar() {
  const bar = $('#selbar');
  const n = state.sel.size;
  bar.hidden = n === 0;
  if (!n) return;
  const max = state.cfg?.maxZipPosts ?? 50;
  setKids(bar, 
    h('strong', null, `${n} post${n === 1 ? '' : 's'} selected`),
    h('a', { class: `btn primary${n > max ? ' disabled' : ''}`, href: n > max ? null : zipHref([...state.sel.values()]), title: n > max ? `At most ${max} posts per ZIP` : 'Stream a ZIP of all files' }, '⇩ ZIP'),
    h('button', { class: 'btn', type: 'button', onclick: () => saveDialog({ posts: [...state.sel.values()] }) }, 'Save to library'),
    h('button', { class: 'btn ghost', type: 'button', onclick: () => { state.sel.clear(); renderSelBar(); syncChecks(); } }, 'Clear'));
}
const zipHref = (posts, extra = '') => `/api/zip?${posts.map((p) => `post=${enc(postKey(p.service, p.creator, p.id))}`).join('&')}${extra}`;
function syncChecks() {
  for (const el of document.querySelectorAll('[data-pk]')) {
    const on = state.sel.has(el.dataset.pk);
    const cb = el.querySelector('input[type=checkbox]');
    if (cb) cb.checked = on;
    el.classList.toggle('sel', on);
  }
}

// ---------------------------------------------------------------- session dialog
async function refreshSessionDot() {
  try { const s = await api('/api/session'); const dot = $('#session-dot'); if (dot) dot.hidden = !s.set; } catch { /* header dot is cosmetic */ }
}

async function sessionDialog() {
  let cur = { set: false, source: '', masked: '' };
  try { cur = await api('/api/session'); } catch { /* show defaults */ }
  const dlg = h('dialog');
  const val = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'paste the session cookie value…' });
  const form = h('form', { method: 'dialog' },
    h('h2', null, 'Pawchive session'),
    h('p', { class: 'muted', style: 'margin:0' },
      'Some endpoints (favorites, account pages) need your Pawchive session cookie. It is stored on this ',
      'server only (data/session.txt), used for upstream API calls, and never sent back to the browser.'),
    h('ol', { class: 'steps' },
      h('li', null, 'Log in to ', h('a', { href: `${state.cfg.site}/account/login`, target: '_blank', rel: 'noopener noreferrer' }, 'pawchive.pw'), ' in this browser.'),
      h('li', null, 'Open developer tools → Application (Firefox: Storage) → Cookies → pawchive.pw.'),
      h('li', null, 'Copy the value of the ', h('code', null, 'session'), ' cookie and paste it below.')),
    cur.set
      ? h('p', { class: 'notice', style: 'margin:0' }, 'A session cookie is set (', h('span', { class: 'mono' }, cur.masked), cur.source === 'env' ? ', from the PAWCHIVE_SESSION env var' : '', ').')
      : h('p', { class: 'muted', style: 'margin:0' }, 'No session cookie is set yet.'),
    h('label', { class: 'field' }, 'Session cookie', val),
    h('div', { class: 'row', style: 'justify-content:flex-end' },
      cur.set ? h('button', { class: 'btn danger', type: 'button', onclick: async (e) => {
        e.preventDefault();
        try { await api('/api/session', { method: 'POST', body: { session: '' } }); toast('Session cookie cleared', 'ok'); dlg.close(); setTimeout(() => location.reload(), 250); } catch (err) { toast(err.message, 'err'); }
      } }, 'Remove') : null,
      h('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
      h('button', { class: 'btn primary', type: 'submit' }, 'Save')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!val.value.trim()) { toast('Paste the cookie value first (or use Remove)', 'err'); return; }
    try {
      await api('/api/session', { method: 'POST', body: { session: val.value } });
      toast('Session cookie saved', 'ok');
      dlg.close();
      setTimeout(() => location.reload(), 250);
    } catch (err) { toast(err.message, 'err'); }
  });
  dlg.append(form);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  val.focus();
}

// ---------------------------------------------------------------- save-to-library dialog
function saveDialog({ posts = null, service, creator, creatorName }) {
  const byCreator = new Map();
  if (posts) for (const p of posts) { const k = `${p.service}/${p.creator}`; if (!byCreator.has(k)) byCreator.set(k, { service: p.service, creator: p.creator, ids: [] }); byCreator.get(k).ids.push(p.id); }
  const all = !posts;
  const dlg = h('dialog', null);
  const since = h('input', { type: 'date', name: 'since' }), until = h('input', { type: 'date', name: 'until' });
  const maxPosts = h('input', { type: 'number', min: '1', placeholder: 'no limit', name: 'maxPosts' });
  const ext = h('input', { type: 'text', placeholder: 'e.g. jpg,png,zip  (blank = everything)', name: 'ext' });
  const meta = h('input', { type: 'checkbox', name: 'includeMeta' }), force = h('input', { type: 'checkbox', name: 'force' });
  const stop = h('input', { type: 'number', min: '1', value: all ? '5' : '', placeholder: 'off', name: 'stop' });
  const form = h('form', { method: 'dialog' },
    h('h2', null, 'Save to library'),
    h('p', { class: 'muted', style: 'margin:0' }, all ? `Every post by ${creatorName || creator} (${service}).` : `${posts.length} selected post(s) from ${byCreator.size} creator(s).`),
    all ? h('div', { class: 'row' }, h('label', { class: 'field grow' }, 'Since', since), h('label', { class: 'field grow' }, 'Until', until)) : null,
    all ? h('div', { class: 'row' }, h('label', { class: 'field grow' }, 'Max posts', maxPosts), h('label', { class: 'field grow' }, 'Stop after N already-saved', stop)) : null,
    h('label', { class: 'field' }, 'Only these file types', ext),
    h('label', { class: 'row' }, meta, 'Also save post.json and content.html'),
    h('label', { class: 'row' }, force, 'Re-download posts already saved'),
    h('div', { class: 'row', style: 'justify-content:flex-end' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
      h('button', { class: 'btn primary', type: 'submit' }, 'Start')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const common = { ext: ext.value.split(',').map((s) => s.trim()).filter(Boolean), includeMeta: meta.checked, force: force.checked };
    try {
      const specs = all
        ? [{ service, creator, creatorName, all: true, since: since.value || undefined, until: until.value || undefined, maxPosts: Number(maxPosts.value) || undefined, stopAfterKnown: Number(stop.value) || undefined, ...common }]
        : [...byCreator.values()].map((g) => ({ service: g.service, creator: g.creator, postIds: g.ids, ...common }));
      for (const s of specs) await api('/api/jobs', { method: 'POST', body: s });
      toast(`Started ${specs.length} job${specs.length === 1 ? '' : 's'}`, 'ok');
      dlg.close(); openDrawer(true);
    } catch (err) { toast(err.message, 'err'); }
  });
  dlg.append(form);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// ---------------------------------------------------------------- downloads drawer + SSE
function openDrawer(open) {
  const d = $('#drawer');
  d.hidden = !open;
  $('#dl-toggle').setAttribute('aria-expanded', String(open));
}
function renderJobs() {
  const jobs = state.jobs;
  const act = jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
  const badge = $('#dl-badge');
  badge.hidden = !act; badge.textContent = act;
  const list = $('#dl-list');
  if (!jobs.length) { setKids(list, h('p', { class: 'muted' }, 'Nothing here yet. Use "Save to library" on a creator or post.')); return; }
  setKids(list, ...[...jobs].reverse().map((j) => {
    const f = j.files, tot = f.total || 0, done = f.done + f.skipped + f.failed + f.missing;
    const pct = j.status === 'done' ? 100 : tot ? Math.min(100, Math.round((done / tot) * 100)) : (j.status === 'running' ? 3 : 0);
    const speed = state.speeds.get(j.id);
    return h('div', { class: 'job' },
      h('div', { class: 'top2' }, h('div', { class: 'nm' }, `${j.creatorName} · ${j.label}`), h('span', { class: `pill ${j.status === 'done' ? 'ok' : ''}` }, j.status)),
      h('div', { class: `bar ${j.status}` }, h('i', { style: `width:${pct}%` })),
      h('div', { class: 'kv' }, `${done}/${tot} files · `, h('b', null, fmtSize(j.bytes)), speed && j.status === 'running' ? ` · ${fmtSize(speed)}/s` : '',
        ` · posts ${j.posts.done + j.posts.skipped}/${j.posts.total}`, f.skipped ? ` · ${f.skipped} already had` : '',
        f.failed ? [' · ', h('span', { class: 'red' }, `${f.failed} failed`)] : '', f.missing ? [' · ', h('span', { class: 'yellow' }, `${f.missing} missing`)] : ''),
      ...(j.active || []).map((a) => h('div', { class: 'act' }, `↓ ${a.name}${a.total ? ` ${Math.round((a.got / a.total) * 100)}%` : ''}`)),
      j.errors?.length ? h('div', { class: 'errs' }, j.errors.slice(-4).map((e) => h('div', null, e))) : null,
      h('div', { class: 'row' },
        j.dir ? h('a', { class: 'btn small', href: `#/library?p=${enc(j.dir)}` }, 'Open in library') : null,
        j.retryable ? h('button', { class: 'btn small', type: 'button', onclick: async (e) => {
          e.target.disabled = true;
          try { await api(`/api/jobs/${j.id}/retry`, { method: 'POST', body: {} }); toast('Retrying', 'ok'); } catch (x) { toast(x.message, 'err'); e.target.disabled = false; }
        } }, j.failedPosts?.length ? `↻ Retry ${j.failedPosts.length} failed post${j.failedPosts.length === 1 ? '' : 's'}` : '↻ Retry') : null,
        j.status === 'queued' || j.status === 'running' ? h('button', { class: 'btn small danger', type: 'button', onclick: () => api(`/api/jobs/${j.id}/cancel`, { method: 'POST', body: {} }).catch((e) => toast(e.message, 'err')) }, 'Cancel') : null));
  }));
}
function onJobs(jobs) {
  const now = performance.now();
  for (const j of jobs) {
    const prev = state.lastBytes.get(j.id);
    if (prev && now > prev.t) {
      const s = ((j.bytes - prev.b) / (now - prev.t)) * 1000;
      state.speeds.set(j.id, 0.6 * (state.speeds.get(j.id) ?? s) + 0.4 * s);
    }
    state.lastBytes.set(j.id, { b: j.bytes, t: now });
    const was = state.seenStatus.get(j.id);
    if (was && was !== j.status && ['done', 'failed', 'cancelled'].includes(j.status)) toast(`${j.creatorName}: job ${j.status}`, j.status === 'done' ? 'ok' : 'err');
    state.seenStatus.set(j.id, j.status);
  }
  state.jobs = jobs;
  renderJobs();
}
function connectEvents() {
  const es = new EventSource('/api/events');
  es.addEventListener('jobs', (e) => { try { onJobs(JSON.parse(e.data)); } catch { /* ignore */ } });
  es.addEventListener('favorites', (e) => {
    const flagged = () => JSON.stringify([state.favWatch?.newIds, state.favWatch?.newCreatorIds, state.favWatch?.newPosts]);
    const before = state.favWatch && flagged();
    try { state.favWatch = JSON.parse(e.data); } catch { return; }
    drawFavBadge();
    drawSessionWarning();
    if (!location.hash.startsWith('#/favorites')) return;
    // re-render (which scrolls to the top) only when the flagged set changed
    if (before && before !== flagged()) render(); else state.drawWatch?.();
  });
}

// ---------------------------------------------------------------- session warning
function drawSessionWarning() {
  const el = $('#session-warn');
  const p = state.favWatch?.sessionProblem;
  el.hidden = !p;
  if (p) setKids(el,
    h('span', null, h('strong', null, p === 'expired' ? 'Your Pawchive session has expired. ' : 'No Pawchive session cookie. '), 'Favorites and the monitor will not work until you add a new one.'),
    h('button', { class: 'btn small primary', type: 'button', onclick: () => sessionDialog() }, 'Update session'));
}

// ---------------------------------------------------------------- favorites watch badge
function drawFavBadge() {
  const a = document.querySelector('#nav a[data-nav="favorites"]');
  if (!a) return;
  const n = state.favWatch?.newCount || 0;
  const b = a.querySelector('.nav-badge');
  if (!n) { b?.remove(); return; }
  if (!b) a.append(h('span', { class: 'badge nav-badge' }));
  a.querySelector('.nav-badge').textContent = n;
}
async function refreshFavBadge() {
  try { state.favWatch = await api('/api/favorites/watch'); drawFavBadge(); drawSessionWarning(); } catch { /* the badge is cosmetic */ }
}

// ---------------------------------------------------------------- generic renderers (the info endpoints are loosely specified)
function renderValue(v, depth = 0) {
  if (v == null) return null;
  if (typeof v === 'string') {
    const href = /^https?:\/\//i.test(v) ? safeHref(v) : null;
    return href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer nofollow' }, v) : v;
  }
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v)) return h('ul', { class: 'list' }, v.slice(0, 40).map((x) => h('li', null, renderValue(x, depth + 1))));
  const text = v.content ?? v.text ?? v.body;
  const rows = Object.entries(v).filter(([k, x]) => x != null && typeof x !== 'object' && k !== 'content' && k !== 'text' && k !== 'body').slice(0, 8);
  const url = v.url || v.link || v.href;
  const imgPath = v.file?.path || v.path || v.image?.path;
  const imgSrc = typeof imgPath === 'string' ? fileRoute(imgPath) : null;
  return h('div', null,
    imgSrc ? h('img', { src: imgSrc, alt: '', loading: 'lazy', style: 'max-width:100%;border-radius:8px;margin-bottom:6px' }) : null,
    typeof url === 'string' ? h('div', null, renderValue(url)) : null,
    typeof text === 'string' ? h('div', { style: 'white-space:pre-wrap;overflow-wrap:anywhere' }, text.slice(0, 1200)) : null,
    rows.length ? h('div', { class: 'kv' }, rows.filter(([k]) => !['url', 'link', 'href'].includes(k)).map(([k, x]) => h('div', null, h('b', null, `${k}: `), String(x).slice(0, 200)))) : null);
}
const infoPanel = (title, v) => (v == null || (Array.isArray(v) && !v.length)) ? null : h('div', { class: 'panel' }, h('h3', null, title), renderValue(v));

// ---------------------------------------------------------------- views
function goCreator(text) {
  const t = text.trim();
  let m = /\/([^/]+)\/user\/([^/?#]+)(?:\/post\/([^/?#]+))?/.exec(t);
  if (!m) { const p = t.split(/[/:]/).filter(Boolean); if (p.length >= 2) m = [null, p[0], p[1], p[2]]; }
  if (!m) { toast('Use service/id or a Pawchive URL', 'err'); return; }
  location.hash = m[3] ? `#/p/${enc(m[1])}/${enc(m[2])}/${enc(m[3])}` : `#/c/${enc(m[1])}/${enc(m[2])}`;
}

async function viewBrowse(root, my, q) {
  let query = q.get('q') || '', service = q.get('s') || '', offset = 0;
  const input = h('input', { type: 'search', class: 'grow', placeholder: 'Search creators by name or id…', value: query, 'aria-label': 'Search creators' });
  const chips = h('div', { class: 'chips' });
  const list = h('div', { class: 'grid creators' });
  const status = h('div', { class: 'muted' });
  const more = h('button', { class: 'btn', type: 'button', hidden: true }, 'Load more');
  const go = h('input', { type: 'text', class: 'grow', placeholder: 'service/id or a Pawchive URL, e.g. fanbox/12345', 'aria-label': 'Open creator or post' });
  setKids(root, 
    h('div', { class: 'hero' },
      h('div', { class: 'hero-head' },
        h('div', { class: 'grow' },
          h('h1', null, 'Browse creators'),
          h('p', { class: 'muted', style: 'margin:4px 0 0' }, 'Search the cached creator index, or open a creator or post directly.')),
        h('button', { class: 'btn', type: 'button', title: 'Re-download the creator index', onclick: () => { load(true, true); } }, '↻ Refresh index')),
      h('div', { class: 'row' }, input),
      chips, status,
      h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); goCreator(go.value); } }, go, h('button', { class: 'btn', type: 'submit' }, 'Open'))),
    list, h('div', { class: 'pager' }, more));

  const card = (c) => {
    const el = h('a', { class: 'card', href: `#/c/${enc(c.service)}/${enc(c.id)}` },
      avatarEl(c),
      h('div', { class: 'body' }, h('div', { class: 't' }, c.name || c.id),
        h('div', { class: 's' }, h('span', { class: 'pill svc' }, c.service), h('span', null, c.id), c.favorited ? h('span', null, `♥ ${c.favorited}`) : null)));
    bannerEl(c, el);
    return el;
  };

  async function load(reset, refresh = false) {
    if (reset) { offset = 0; setKids(list, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })); }
    try {
      const r = await api(`/api/creators?q=${enc(query)}&service=${enc(service)}&limit=48&offset=${offset}${refresh ? '&refresh=1' : ''}`);
      if (my !== state.token) return;
      if (reset) setKids(list, );
      list.append(...r.items.map(card));
      offset += r.items.length;
      more.hidden = offset >= r.total;
      setKids(status, `${r.total.toLocaleString()} creator${r.total === 1 ? '' : 's'}`, r.stale ? h('span', { class: 'yellow' }, ' · showing a cached index (the API could not be reached)') : '',
        r.loadedAt ? h('span', { class: 'faint' }, ` · index from ${new Date(r.loadedAt).toLocaleString()}`) : '');
      if (reset && !r.items.length) setKids(list, h('p', { class: 'muted' }, 'No creators match. If you know the id, use "Open" above.'));
    } catch (e) {
      if (my !== state.token) return;
      setKids(list, errorPanel(e, 'The creator index could not be loaded. You can still open a creator directly with service/id above.'));
      status.textContent = ''; more.hidden = true;
    }
  }
  const setUrl = () => history.replaceState(null, '', `#/?${new URLSearchParams({ ...(query ? { q: query } : {}), ...(service ? { s: service } : {}) })}`);
  input.addEventListener('input', debounce(() => { query = input.value; setUrl(); load(true); }, 250));
  more.addEventListener('click', () => load(false));
  setKids(status, loading('Loading the creator index (the first load can take a while)…'));
  try {
    const sv = await api('/api/services');
    if (my !== state.token) return;
    const mk = (val, label, n) => h('button', { class: `chip${service === val ? ' on' : ''}`, type: 'button', onclick: () => { service = val; setUrl(); for (const c of chips.children) c.classList.toggle('on', c.dataset.v === val); load(true); }, 'data-v': val }, label, n != null ? h('span', { class: 'n' }, n.toLocaleString()) : null);
    setKids(chips, mk('', 'All', sv.total), ...sv.services.map((s) => mk(s.service, s.service, s.count)));
  } catch { /* the error is surfaced by load() */ }
  await load(true);
  if (my === state.token) input.focus({ preventScroll: true });
}

async function viewCreator(root, my, [service, id], q) {
  const offset = Number(q.get('o')) || 0, query = q.get('q') || '', tag = q.get('tag') || '';
  setKids(root, loading('Loading creator…'));
  const params = `o=${offset}${query ? `&q=${enc(query)}` : ''}${tag ? `&tag=${enc(tag)}` : ''}`;
  const [bundle, page, done] = await Promise.allSettled([
    api(`/api/creator/${enc(service)}/${enc(id)}`), api(`/api/creator/${enc(service)}/${enc(id)}/posts?${params}`),
    api(`/api/state/done?service=${enc(service)}&creator=${enc(id)}`)]);
  try { state.favWatch = await api('/api/favorites/watch'); } catch { /* badges are optional */ }
  if (my !== state.token) return;
  const creatorKey = `${service}/${id}`;
  const newIds = state.favWatch?.newPosts?.[creatorKey] || [];
  if (page.status === 'rejected' && bundle.status === 'rejected') { setKids(root, errorPanel(page.reason, 'Check the service and id, and whether the API needs a session cookie.')); return; }
  const b = bundle.status === 'fulfilled' ? bundle.value : { profile: null, errors: {} };
  const savedIds = new Set(done.status === 'fulfilled' ? done.value.done : []);
  const name = b.profile?.name || id;
  document.title = `${name} · Pawchive Web`;

  const nav = (o) => `#/c/${enc(service)}/${enc(id)}?${new URLSearchParams({ o, ...(query ? { q: query } : {}), ...(tag ? { tag } : {}) })}`;
  const search = h('input', { type: 'search', class: 'grow', placeholder: 'Search this creator’s posts…', value: query, 'aria-label': 'Search posts' });
  const grid = h('div', { class: 'grid posts' });
  const drawPosts = (pg) => {
    if (!pg.posts.length) { setKids(grid, h('p', { class: 'muted' }, offset ? 'No more posts.' : 'No posts found.')); return; }
    setKids(grid, ...pg.posts.map((p) => {
      const key = postKey(service, id, p.id);
      const item = { service, creator: id, id: p.id, title: p.title };
      const cb = h('input', { type: 'checkbox', 'aria-label': `Select ${p.title || p.id}`, checked: state.sel.has(key) });
      cb.addEventListener('change', () => { if (cb.checked) state.sel.set(key, item); else state.sel.delete(key); renderSelBar(); syncChecks(); });
      return h('article', { class: `post${state.sel.has(key) ? ' sel' : ''}`, 'data-pk': key },
        h('label', { class: 'chk' }, cb),
        h('a', { class: 'cover', href: `#/p/${enc(service)}/${enc(id)}/${enc(p.id)}` },
          h('div', { class: 'thumb' }, (() => { if (!p.thumb) return '▤'; const im = h('img', { src: p.thumb, loading: 'lazy', alt: '' }); im.addEventListener('error', () => { im.remove(); div.append('▤'); }); const div = h('div'); div.append(im); return div; })()),
          h('div', { class: 'info' }, h('div', { class: 'ttl' }, p.title || `Post ${p.id}`),
            h('div', { class: 'meta' }, fmtDate(p.published || p.added), p.fileCount != null ? h('span', null, `${p.fileCount} file${p.fileCount === 1 ? '' : 's'}`) : null,
              savedIds.has(p.id) ? h('span', { class: 'pill ok' }, '✓ saved') : null,
              newIds.includes(String(p.id)) ? h('span', { class: 'newpill' }, 'NEW') : null))));
    }));
  };
  if (page.status === 'fulfilled') drawPosts(page.value); else setKids(grid, errorPanel(page.reason));
  const pg = page.status === 'fulfilled' ? page.value : { hasMore: false, nextOffset: offset };

  const side = [
    b.profile ? h('div', { class: 'panel' }, h('h3', null, 'Profile'), h('div', { class: 'kv' },
      Object.entries(b.profile).filter(([, v]) => v != null && typeof v !== 'object' && !['name', 'id', 'service'].includes(v)).slice(0, 10).map(([k, v]) => h('div', null, h('b', null, `${k}: `), String(v).slice(0, 120))))) : null,
    b.tags?.length ? h('div', { class: 'panel' }, h('h3', null, 'Tags'), h('div', { class: 'chips' }, b.tags.slice(0, 40).map((t) => {
      const label = typeof t === 'string' ? t : (t.tag ?? t.name ?? JSON.stringify(t)); return h('a', { class: `chip${tag === label ? ' on' : ''}`, href: `#/c/${enc(service)}/${enc(id)}?tag=${enc(label)}` }, label, t.post_count ? h('span', { class: 'n' }, t.post_count) : null);
    }))) : null,
    infoPanel('Links', b.links), infoPanel('Announcements', b.announcements), infoPanel('Fan cards', b.fancards),
  ].filter(Boolean);

  setKids(root, 
    h('div', { class: 'crumbs' }, h('a', { href: '#/' }, 'Browse'), '›', h('span', null, service)),
    (() => { const head = h('div', { class: 'head' },
      avatarEl({ service, id, name }, true),
      h('div', { class: 'grow' }, h('h1', null, name), h('div', { class: 'row muted' }, h('span', { class: 'pill svc' }, service), h('span', { class: 'mono' }, id),
        tag ? h('a', { class: 'pill', href: `#/c/${enc(service)}/${enc(id)}` }, `tag: ${tag} ✕`) : null)),
      h('button', { class: 'btn primary', type: 'button', onclick: () => saveDialog({ service, creator: id, creatorName: name }) }, '⇩ Save all to library'),
      h('a', { class: 'btn ghost', href: `${state.cfg.site}/${enc(service)}/user/${enc(id)}`, target: '_blank', rel: 'noopener noreferrer' }, 'Open on Pawchive ↗'));
      bannerEl({ service, id, name }, head); return head; })(),
    newIds.length ? h('div', { class: 'notice row new-banner' },
      h('strong', { class: 'grow' }, `${newIds.length} new post${newIds.length === 1 ? '' : 's'} since you last marked this creator seen.`),
      h('button', { class: 'btn small primary', type: 'button', onclick: () => saveDialog({ posts: newIds.map((pid) => ({ service, creator: id, id: pid })) }) }, 'Save new posts'),
      h('button', { class: 'btn small ghost', type: 'button', onclick: async () => {
        try {
          state.favWatch = await api('/api/favorites/dismiss', { method: 'POST', body: { ids: [creatorKey] } });
          drawFavBadge(); render();
        } catch (e) { toast(e.message, 'err'); }
      } }, 'Mark as seen')) : null,
    h('div', { class: 'two' },
      h('div', null,
        h('form', { class: 'row', style: 'margin-bottom:14px', onsubmit: (e) => { e.preventDefault(); location.hash = `#/c/${enc(service)}/${enc(id)}?${new URLSearchParams({ ...(search.value ? { q: search.value } : {}), ...(tag ? { tag } : {}) })}`; } }, search, h('button', { class: 'btn', type: 'submit' }, 'Search')),
        grid,
        h('div', { class: 'pager' },
          h('a', { class: 'btn', href: nav(Math.max(0, offset - (pg.count || 50))), hidden: offset === 0 }, '‹ Newer'),
          h('span', { class: 'muted' }, pg.count ? `posts ${offset + 1}–${offset + pg.count}` : ''),
          h('a', { class: 'btn', href: nav(pg.nextOffset), hidden: !pg.hasMore }, 'Older ›'))),
      h('div', { class: 'side' }, side)));
  renderSelBar();
}

async function viewPost(root, my, [service, creator, id], q) {
  setKids(root, loading('Loading post…'));
  let post;
  try { post = await api(`/api/post/${enc(service)}/${enc(creator)}/${enc(id)}`); } catch (e) { if (my === state.token) setKids(root, errorPanel(e)); return; }
  if (my !== state.token) return;
  document.title = `${post.title || id} · Pawchive Web`;
  const files = post.files;
  const images = files.filter((f) => f.media === 'image');
  const lbItems = images.map((f) => ({ src: f.url, thumb: f.thumb, name: f.name, download: f.download }));
  const picked = new Set();
  const zipSel = h('a', { class: 'btn', hidden: true }, '⇩ ZIP selected');
  const updateSel = () => { zipSel.hidden = !picked.size; zipSel.setAttribute('href', zipHref([{ service, creator, id }], `&files=${[...picked].join(',')}`)); zipSel.textContent = `⇩ ZIP ${picked.size} selected`; };
  const pickBox = (f) => { const cb = h('input', { type: 'checkbox', 'aria-label': `Select ${f.name}` }); cb.addEventListener('change', () => { cb.checked ? picked.add(f.index) : picked.delete(f.index); updateSel(); }); return cb; };

  const gallery = images.length ? h('div', { class: 'gallery' }, images.map((f, i) => h('figure', null,
    h('label', { class: 'chk' }, pickBox(f)),
    h('img', { src: f.thumb || f.url, loading: 'lazy', alt: f.name, onclick: () => openLightbox(lbItems, i) }),
    h('figcaption', null, h('span', { title: f.name }, f.name), h('a', { href: f.download, 'aria-label': `Download ${f.name}` }, '⇩'))))) : null;
  const media = files.filter((f) => f.media === 'video' || f.media === 'audio').map((f) => h('div', { class: 'media-box' },
    f.media === 'video' ? h('video', { controls: true, preload: 'metadata', src: f.url }) : h('audio', { controls: true, preload: 'none', src: f.url }),
    h('div', { class: 'file-row' }, pickBox(f), h('span', { class: 'nm' }, f.name), h('a', { class: 'btn small', href: f.download }, '⇩ Download'))));
  const others = files.filter((f) => !['image', 'video', 'audio'].includes(f.media));
  const icon = (f) => ({ archive: '▣', other: '▤' }[f.media] || '▤');

  const tabBody = h('div', null);
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const showTab = async (name) => {
    for (const t of tabs.children) t.classList.toggle('on', t.dataset.t === name);
    setKids(tabBody, loading());
    try {
      if (name === 'comments') {
        const c = await api(`/api/post/${enc(service)}/${enc(creator)}/${enc(id)}/comments`);
        setKids(tabBody, Array.isArray(c) && c.length ? h('div', { class: 'panel' }, c.map((x) => h('div', { class: 'comment' },
          h('div', { class: 'who' }, x.commenter_name || x.user || x.author || 'anonymous', ' · ', fmtDate(x.published || x.added)), h('p', null, String(x.content ?? x.message ?? x.text ?? '')))))
          : h('p', { class: 'muted' }, 'No comments.'));
      } else if (name === 'revisions') {
        const r = await api(`/api/post/${enc(service)}/${enc(creator)}/${enc(id)}/revisions`);
        setKids(tabBody, Array.isArray(r) && r.length ? h('div', { class: 'panel' }, r.map((x, i) => h('div', { class: 'comment' },
          h('div', { class: 'who' }, `Revision ${x.revision_id ?? i + 1} · ${fmtDate(x.edited || x.published || x.added)}`), h('p', null, String(x.title ?? ''))))) : h('p', { class: 'muted' }, 'No revisions.'));
      } else {
        setKids(tabBody, h('pre', { class: 'json mono' }, JSON.stringify(post, null, 2)));
      }
    } catch (e) { setKids(tabBody, errorPanel(e)); }
  };
  for (const [k, label] of [['comments', 'Comments'], ['revisions', 'Revisions'], ['json', 'Raw JSON']]) tabs.append(h('button', { class: 'tab', type: 'button', role: 'tab', 'data-t': k, onclick: () => showTab(k) }, label));

  const content = post.content?.trim() ? h('div', { class: 'content' }) : null;
  if (content) content.append(sanitize(post.content));
  content?.addEventListener('click', (e) => { if (e.target.tagName === 'IMG') { const src = e.target.getAttribute('src'); openLightbox([{ src, name: e.target.alt || 'image', download: `${src}?dl=1` }], 0); } });

  setKids(root, 
    h('div', { class: 'crumbs' }, h('a', { href: '#/' }, 'Browse'), '›', h('a', { href: `#/c/${enc(service)}/${enc(creator)}` }, `${service}/${creator}`), '›', h('span', null, id)),
    h('div', { class: 'head' },
      h('div', { class: 'grow' }, h('h1', null, post.title || `Post ${id}`),
        h('div', { class: 'row muted' }, h('span', null, fmtDate(post.published || post.added)), post.edited ? h('span', null, `edited ${fmtDate(post.edited)}`) : null,
          h('span', null, `${files.length} file${files.length === 1 ? '' : 's'}`), ...post.tags.slice(0, 12).map((t) => h('span', { class: 'pill' }, typeof t === 'string' ? t : JSON.stringify(t))))),
      files.length ? h('a', { class: 'btn primary', href: zipHref([{ service, creator, id }], '&meta=1') }, '⇩ Download all (ZIP)') : null, zipSel,
      h('button', { class: 'btn', type: 'button', onclick: () => saveDialog({ posts: [{ service, creator, id, title: post.title }] }) }, 'Save to library'),
      h('a', { class: 'btn ghost', href: `${state.cfg.site}/${enc(service)}/user/${enc(creator)}/post/${enc(id)}`, target: '_blank', rel: 'noopener noreferrer' }, 'Open on Pawchive ↗')),
    post.embed?.url ? h('div', { class: 'notice', style: 'margin-bottom:14px' }, 'Embedded link: ', h('a', { href: safeHref(post.embed.url) || '#', target: '_blank', rel: 'noopener noreferrer nofollow' }, post.embed.subject || post.embed.url)) : null,
    content, gallery ? h('div', { class: 'panel', style: 'margin-top:14px' }, h('h2', null, `Images (${images.length})`), gallery) : null,
    media.length ? h('div', { class: 'panel' }, h('h2', null, 'Media'), h('div', { class: 'media-box' }, media)) : null,
    others.length ? h('div', { class: 'panel' }, h('h2', null, 'Files'), h('div', { class: 'files' }, others.map((f) => h('div', { class: 'file-row' }, pickBox(f), h('span', { class: 'ic' }, icon(f)), h('span', { class: 'nm', title: f.name }, f.name), h('a', { class: 'btn small', href: f.download }, '⇩ Download'))))) : null,
    !files.length && !content ? h('p', { class: 'muted' }, 'This post has no content or files.') : null,
    tabs, tabBody);
  renderSelBar();
}

async function viewLibrary(root, my, q) {
  const p = q.get('p') || '';
  setKids(root, loading());
  let r;
  try { r = await api(`/api/library/dir?path=${enc(p)}`); } catch (e) { setKids(root, errorPanel(e, 'Nothing saved here yet.')); return; }
  if (my !== state.token) return;
  const segs = p.split('/').filter(Boolean);
  const crumbs = [h('a', { href: '#/library' }, 'Library')];
  segs.forEach((s, i) => crumbs.push('›', h('a', { href: `#/library?p=${enc(segs.slice(0, i + 1).join('/'))}` }, s)));
  const remove = (rel, what) => h('button', { class: 'btn small ghost danger', type: 'button', title: `Delete ${what}`, 'aria-label': `Delete ${what}`, onclick: async () => {
    if (!window.confirm(`Permanently delete ${what} from the library?\n\n${rel}`)) return;
    try { await api('/api/library/delete', { method: 'POST', body: { path: rel } }); toast('Deleted', 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  } }, '✕');
  const imgs = r.items.filter((i) => i.media === 'image').map((i) => ({ src: `/lib/${[...segs, i.name].map(enc).join('/')}`, name: i.name, download: `/lib/${[...segs, i.name].map(enc).join('/')}?dl=1` }));
  setKids(root, 
    h('div', { class: 'head' }, h('div', { class: 'grow' }, h('h1', null, 'Library'), h('div', { class: 'crumbs' }, crumbs)),
      h('a', { class: 'btn primary', href: `/api/library/zip?path=${enc(p)}` }, '⇩ Download this folder (ZIP)')),
    r.items.length ? h('div', { class: 'panel', style: 'padding:0' }, r.items.map((it) => {
      const rel = [...segs, it.name].join('/');
      const url = `/lib/${rel.split('/').map(enc).join('/')}`;
      if (it.type === 'dir') return h('div', { class: 'lib-row' }, h('span', { class: 'ic' }, '▸'), h('a', { class: 'nm', href: `#/library?p=${enc(rel)}` }, it.name), h('span', { class: 'faint' }, `${it.children} item${it.children === 1 ? '' : 's'}`),
        h('a', { class: 'btn small ghost', href: `/api/library/zip?path=${enc(rel)}` }, 'ZIP'), remove(rel, `the folder “${it.name}” and everything in it`));
      const idx = imgs.findIndex((x) => x.name === it.name);
      return h('div', { class: 'lib-row' },
        it.media === 'image' ? h('img', { class: 'th', src: url, loading: 'lazy', alt: '', onclick: () => openLightbox(imgs, idx) }) : h('span', { class: 'ic' }, '▤'),
        it.media === 'image' ? h('a', { class: 'nm', href: url, onclick: (e) => { e.preventDefault(); openLightbox(imgs, idx); } }, it.name) : h('a', { class: 'nm', href: url, target: '_blank', rel: 'noopener' }, it.name),
        h('span', { class: 'faint' }, fmtSize(it.size)), h('a', { class: 'btn small ghost', href: `${url}?dl=1` }, '⇩'), remove(rel, `the file “${it.name}”`));
    })) : h('div', { class: 'notice' }, p ? 'This folder is empty.' : 'Nothing saved yet. Open a creator and use “Save all to library”, or select posts and save them.'));
}

function viewHash(root) {
  const input = h('input', { type: 'text', class: 'grow mono', placeholder: '64-character SHA-256 of a file', 'aria-label': 'SHA-256' });
  const out = h('div', { style: 'margin-top:14px' });
  setKids(root, h('h1', { style: 'margin-bottom:12px' }, 'Hash lookup'), h('p', { class: 'muted' }, 'Find which post a file belongs to. Archived file names are their SHA-256, so the name of a downloaded file works here.'),
    h('form', { class: 'row', onsubmit: async (e) => {
      e.preventDefault();
      const v = input.value.trim().replace(/\.[^.]*$/, '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(v)) { toast('Enter a 64-character hex SHA-256', 'err'); return; }
      setKids(out, loading());
      try { setKids(out, h('pre', { class: 'json mono' }, JSON.stringify(await api(`/api/hash/${v}`), null, 2))); } catch (err) { setKids(out, errorPanel(err)); }
    } }, input, h('button', { class: 'btn primary', type: 'submit' }, 'Look up')), out);
}

async function viewFavorites(root, my, q) {
  const type = q.get('type') === 'post' ? 'post' : 'artist';
  document.title = 'Favorites · Pawchive Web';
  const tab = (val, label) => h('a', { class: `chip${type === val ? ' on' : ''}`, href: val === 'artist' ? '#/favorites' : '#/favorites?type=post' }, label);
  const list = h('div', { class: 'grid creators' });
  if (!state.favWatch) await refreshFavBadge();
  if (my !== state.token) return;
  const watchPanel = h('div', { class: 'panel fav-watch' });

  const drawWatch = () => {
    const s = state.favWatch;
    if (!s) { setKids(watchPanel, loading()); return; }
    const iv = h('select', { 'aria-label': 'Refresh interval', disabled: !s.enabled },
      ...FAV_INTERVALS.map((n) => h('option', { value: n, ...(n === s.intervalSec ? { selected: true } : {}) }, fmtInterval(n))),
      FAV_INTERVALS.includes(s.intervalSec) ? null : h('option', { value: s.intervalSec, selected: true }, fmtInterval(s.intervalSec)));
    iv.addEventListener('change', async () => {
      try {
        state.favWatch = await api('/api/favorites/watch', { method: 'POST', body: { intervalSec: Number(iv.value) } });
        toast(`Checking every ${fmtInterval(state.favWatch.intervalSec)}`, 'ok'); drawWatch();
      } catch (e) { toast(e.message, 'err'); }
    });
    setKids(watchPanel,
      h('div', { class: 'fav-watch-head' },
        h('h3', { style: 'margin:0' }, 'Favorites monitor'),
        h('div', { class: 'row', style: 'margin-left:auto' },
          h('button', { class: `btn small${s.enabled ? ' ghost' : ' primary'}`, type: 'button', onclick: async (e) => {
            e.target.disabled = true;
            try {
              state.favWatch = await api('/api/favorites/watch', { method: 'POST', body: { enabled: !s.enabled } });
              if (state.favWatch.enabled) { toast(`Watching favourites — checking every ${fmtInterval(state.favWatch.intervalSec)}`, 'ok'); await checkNow(true); }
              else toast('Watch turned off', 'ok');
              drawWatch(); drawFavBadge();
            } catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
          } }, s.enabled ? 'Turn off' : 'Turn on'),
          h('label', { class: 'row', style: 'gap:6px;font-size:.85rem;color:var(--muted)' }, 'every', iv))),
      h('div', { class: 'kv' },
        s.enabled ? h('span', { class: 'pill ok' }, 'watching') : h('span', { class: 'pill' }, 'off'),
        s.lastCheck ? h('span', null, `last check ${new Date(s.lastCheck).toLocaleString()}`) : h('span', { class: 'muted' }, 'never checked'),
        s.lastError ? h('span', { class: 'red' }, `· ${s.lastError}`) : null,
        s.notifyError ? h('span', { class: 'red' }, `· ${s.notifyError}`) : null,
        s.pendingIndex ? h('span', { class: 'muted' }, `· still recording posts for ${s.pendingIndex} creator${s.pendingIndex === 1 ? '' : 's'}`) : null,
        s.newCount ? h('span', { class: 'newpill' }, newSummary(s)) : null),
      h('div', { class: 'row' },
        h('button', { class: 'btn small', type: 'button', onclick: () => checkNow() }, '↻ Check now'),
        s.notifyConfigured ? h('button', { class: 'btn small ghost', type: 'button', onclick: async (e) => {
          const b = e.target; b.disabled = true;
          try { await api('/api/notify/test', { method: 'POST', body: {} }); toast('Test notification sent', 'ok'); } catch (x) { toast(x.message, 'err'); }
          b.disabled = false;
        } }, 'Test notification') : null,
        s.newCount ? h('button', { class: 'btn small ghost', type: 'button', onclick: dismissAll }, `✓ Mark all ${s.newCount} as seen`) : null,
        h('span', { class: 'muted', style: 'font-size:.82rem' }, 'Flags new uploads and newly favourited posts until you mark them seen.'),
        s.notifyConfigured ? null : h('span', { class: 'faint', style: 'font-size:.82rem' }, 'Set NOTIFY_URL in .env to get notifications.'),
        !s.enabled && Object.keys(s.auto || {}).length ? h('span', { class: 'yellow', style: 'font-size:.82rem' }, 'Auto-download only runs while the monitor is on.') : null));
  };

  const checkNow = async (silent = false) => {
    try {
      const s = await api('/api/favorites/check', { method: 'POST', body: {} });
      state.favWatch = s; drawWatch(); drawFavBadge();
      if (s.lastError) toast(s.lastError, 'err');
      else if (!silent) toast(s.newCount ? newSummary(s) : 'Nothing new', s.newCount ? 'ok' : '');
      if (s.newCount) render();
    } catch (e) { if (!silent) toast(e.message, 'err'); }
  };
  const dismissAll = async () => {
    try {
      state.favWatch = await api('/api/favorites/dismiss', { method: 'POST', body: { all: true } });
      drawWatch(); drawFavBadge(); render();
    } catch (e) { toast(e.message, 'err'); }
  };

  setKids(root,
    h('div', { class: 'hero' },
      h('div', { class: 'hero-head' },
        h('div', { class: 'grow' },
          h('h1', null, 'Favorites'),
          h('p', { class: 'muted', style: 'margin:4px 0 0' }, 'The creators and posts you favourited on pawchive.pw — newest first, loaded with your session cookie.')),
        h('button', { class: 'btn', type: 'button', onclick: () => sessionDialog() }, 'Session…')),
      h('div', { class: 'chips' }, tab('artist', 'Creators'), tab('post', 'Posts')),
      watchPanel),
    list);
  state.drawWatch = drawWatch;
  drawWatch();
  setKids(list, loading('Loading favorites…'));
  try {
    const r = await api(`/api/favorites?type=${type}&fresh=1`);
    if (my !== state.token) return;
    if (!r.items.length) { setKids(list, h('p', { class: 'muted' }, type === 'artist' ? 'No favourited creators yet.' : 'No favourited posts yet.')); return; }
    // NEW pill + "mark as seen" button on a flagged card
    const flag = (card, key, label) => {
      card.classList.add('fav-new');
      card.append(
        h('span', { class: 'newpill' }, 'NEW'),
        h('button', { class: 'fav-dismiss', type: 'button', title: 'Mark as seen', 'aria-label': `Mark ${label} as seen`, onclick: async (e) => {
          e.preventDefault();
          try {
            state.favWatch = await api('/api/favorites/dismiss', { method: 'POST', body: { ids: [key] } });
            card.classList.remove('fav-new');
            for (const x of card.querySelectorAll('.newpill, .fav-dismiss')) x.remove();
            drawWatch(); drawFavBadge();
          } catch (err) { toast(err.message, 'err'); }
        } }, '✕'));
    };
    if (type === 'artist') {
      setKids(list, ...r.items.map((c) => {
        const main = h('a', { class: 'card-main', href: `#/c/${enc(c.service)}/${enc(c.id)}` },
          avatarEl({ service: c.service || '', id: String(c.id), name: c.name || String(c.id) }),
          h('div', { class: 'body' }, h('div', { class: 't' }, c.name || c.id),
            h('div', { class: 's' }, h('span', { class: 'pill svc' }, c.service || ''), h('span', null, c.id),
              c.updated || c.indexed ? h('span', null, `updated ${fmtWhen(c.updated || c.indexed)}`) : null)));
        const card = h('div', { class: 'card' }, main);
        if (c.service) bannerEl({ service: c.service, id: String(c.id), name: c.name || '' }, card);
        const key = `${c.service}/${c.id}`;
        if (c.isNew) {
          flag(card, key, c.name || String(c.id));
          const n = state.favWatch?.newPosts?.[key]?.length;
          if (n) main.querySelector('.s').append(h('span', { class: 'newpill' }, `${n} new post${n === 1 ? '' : 's'}`));
        }
        if (c.service) {
          const cb = h('input', { type: 'checkbox', checked: !!state.favWatch?.auto?.[key], 'aria-label': `Auto-download new posts from ${c.name || c.id}` });
          cb.addEventListener('change', async () => {
            cb.disabled = true;
            try {
              state.favWatch = await api('/api/favorites/auto', { method: 'POST', body: { service: c.service, id: String(c.id), enabled: cb.checked } });
              drawWatch();
              toast(cb.checked ? `New posts from ${c.name || c.id} will be saved to the library` : 'Auto-download off', 'ok');
            } catch (e) { cb.checked = !cb.checked; toast(e.message, 'err'); }
            cb.disabled = false;
          });
          card.append(h('label', { class: 'auto-dl' }, cb, 'Auto-download'));
        }
        return card;
      }));
    } else {
      setKids(list, ...r.items.map((p) => {
        const creator = p.user ?? p.creator ?? null;
        // with a creator id it links straight to the post; without one we can't guess, so show it unlinked
        const href = creator != null ? `#/p/${enc(p.service)}/${enc(creator)}/${enc(p.id)}` : (p.title == null ? `#/c/${enc(p.service)}/${enc(p.id)}` : null);
        const main = h('a', { class: 'card-main', ...(href ? { href } : { style: 'cursor:default' }) },
          h('div', { class: 'avatar' }, '▤'),
          h('div', { class: 'body' }, h('div', { class: 't' }, p.title || `Post ${p.id}`),
            h('div', { class: 's' }, h('span', { class: 'pill svc' }, p.service || ''), h('span', null, creator != null ? `${p.service}/${creator} · ${p.id}` : String(p.id)))));
        if (!href) main.setAttribute('aria-disabled', 'true');
        const card = h('div', { class: 'card' }, main);
        if (p.isNew) flag(card, favKeyOf(p), p.title || `post ${p.id}`);
        return card;
      }));
    }
  } catch (e) {
    if (my !== state.token) return;
    const needsSession = /session/i.test(e.message);
    setKids(list, h('div', { class: 'notice' },
      h('strong', null, needsSession ? 'Favorites need your Pawchive session cookie.' : 'Something went wrong: '), needsSession ? null : (e.message || String(e)),
      needsSession ? h('div', { class: 'muted', style: 'margin-top:6px' }, 'Paste the cookie value in the Session dialog — it stays on this server and is used for upstream calls only.') : null,
      needsSession ? h('div', { style: 'margin-top:10px' }, h('button', { class: 'btn primary', type: 'button', onclick: () => sessionDialog() }, 'Set session cookie')) : null));
  }
}

async function viewApi(root, my) {
  setKids(root, loading('Reading the live API spec…'));
  const draw = (d, err) => {
    const rows = Object.keys(d?.defaults || {}).map((k) => {
      const res = d.resolved?.[k], def = d.defaults[k], cur = d.current?.[k] || def;
      // status compares the path *in use* with the live spec, not the built-in default
      const inUse = cur === res;
      const status = !res ? h('span', { class: 'red' }, d.unresolved?.[k] || 'unresolved')
        : inUse && cur === def ? h('span', { class: 'green' }, '✓ matches spec')
        : inUse ? h('span', { class: 'cyan' }, `✓ using spec path${def !== res ? ` (default was ${def})` : ''}`)
        : h('span', { class: 'yellow' }, `↻ stale — spec says ${res}; re-fetch`);
      return h('tr', null, h('td', { class: 'mono' }, k), h('td', { class: 'mono' }, cur),
        h('td', null, status));
    });
    setKids(root, h('div', { class: 'head' }, h('div', { class: 'grow' }, h('h1', null, 'API check'),
      h('div', { class: 'muted' }, `Endpoints are corrected automatically from ${state.cfg.site}/api/swagger_schema.`)),
      h('button', { class: 'btn', type: 'button', onclick: async (e) => { e.target.disabled = true; try { draw(await api('/api/endpoints/refresh', { method: 'POST', body: {} })); toast('Spec refreshed', 'ok'); } catch (x) { toast(x.message, 'err'); e.target.disabled = false; } } }, '↻ Re-fetch spec')),
      err ? errorPanel(err, 'The spec could not be fetched; built-in default paths are in use.') : null,
      h('div', { class: 'panel' }, h('div', { class: 'kv', style: 'margin-bottom:8px' },
        `Server: v${state.cfg.version} on Node ${state.cfg.node} · site ${state.cfg.site} · files ${state.cfg.filesBase} · session cookie ${state.cfg.hasSession ? `set (${state.cfg.sessionSource || 'unknown'}${state.cfg.sessionMasked ? `, ${state.cfg.sessionMasked}` : ''})` : 'not set'} · `,
        h('button', { class: 'btn small', type: 'button', onclick: sessionDialog }, 'Change…'),
        d?.fetchedAt ? ` · spec fetched ${new Date(d.fetchedAt).toLocaleString()}` : ''),
        rows.length ? h('table', { class: 't' }, h('thead', null, h('tr', null, h('th', null, 'Endpoint'), h('th', null, 'Path in use'), h('th', null, 'Status'))), h('tbody', null, rows)) : null),
      d?.unused?.length ? h('div', { class: 'panel' }, h('h2', null, 'Other GET endpoints in the spec'), h('ul', { class: 'list mono' }, d.unused.map((u) => h('li', null, u)))) : null);
  };
  try { const d = await api('/api/endpoints'); if (my === state.token) draw(d); } catch (e) { if (my === state.token) draw({ defaults: {}, resolved: {}, unresolved: {} }, e); }
}

// ---------------------------------------------------------------- router
async function render() {
  const my = ++state.token;
  const root = $('#app');
  const raw = location.hash.slice(1) || '/';
  const [pth, qs] = raw.split('?');
  const parts = pth.split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  const q = new URLSearchParams(qs || '');
  for (const a of document.querySelectorAll('#nav a')) a.classList.toggle('on', a.dataset.nav === ({ library: 'library', hash: 'hash', api: 'api', favorites: 'favorites' }[parts[0]] || 'browse'));
  document.title = 'Pawchive Web';
  window.scrollTo(0, 0);
  const RESERVED = new Set(['c', 'p', 'library', 'hash', 'api', 'favorites']);
  // deep links: #/service/id, #/service/id/post/id and #/service/user/id[/post/id] all work
  const isDeep = parts.length >= 2 && !RESERVED.has(parts[0]);
  try {
    if (!parts.length) await viewBrowse(root, my, q);
    else if (parts[0] === 'c' && parts.length >= 3) await viewCreator(root, my, parts.slice(1, 3), q);
    else if (parts[0] === 'p' && parts.length >= 4) await viewPost(root, my, parts.slice(1, 4), q);
    else if (isDeep && parts[1] === 'user' && parts.length >= 3) {
      const pi = parts.indexOf('post', 3);
      if (pi > 2 && parts.length > pi + 1) await viewPost(root, my, [parts[0], parts[2], parts[pi + 1]], q);
      else await viewCreator(root, my, [parts[0], parts[2]], q);
    } else if (isDeep && parts.length >= 4 && parts[2] === 'post') await viewPost(root, my, [parts[0], parts[1], parts[3]], q);
    else if (isDeep) await viewCreator(root, my, [parts[0], parts[1]], q);
    else if (parts[0] === 'favorites') await viewFavorites(root, my, q);
    else if (parts[0] === 'library') await viewLibrary(root, my, q);
    else if (parts[0] === 'hash') viewHash(root);
    else if (parts[0] === 'api') await viewApi(root, my);
    else setKids(root, h('div', { class: 'notice' }, 'Page not found. ', h('a', { href: '#/' }, 'Go to Browse')));
  } catch (e) { if (my === state.token) setKids(root, errorPanel(e)); }
  renderSelBar();
}

async function init() {
  try { state.cfg = await api('/api/config'); } catch (e) { $('#app').replaceChildren(errorPanel(e)); return; }
  $('#session-btn').addEventListener('click', () => sessionDialog());
  refreshSessionDot();
  refreshFavBadge();
  $('#dl-toggle').addEventListener('click', () => openDrawer($('#drawer').hidden));
  $('#dl-close').addEventListener('click', () => openDrawer(false));
  $('#dl-clear').addEventListener('click', () => api('/api/jobs/clear', { method: 'POST', body: {} }).catch((e) => toast(e.message, 'err')));
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) { const s = $('input[type=search]'); if (s) { e.preventDefault(); s.focus(); } }
  });
  window.addEventListener('hashchange', render);
  connectEvents();
  renderJobs();
  render();
}
init();
