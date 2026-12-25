#!/usr/bin/env node
/**
 * pawchive-web - browse and download Pawchive archives from a browser.
 *
 * Zero dependencies, Node 26+ (fetch, zlib.crc32, node:test). Single server file,
 * static front-end in ./public.
 *
 *   - spec-driven API client (endpoints auto-correct from /api/swagger_schema)
 *   - cached creator index, creator / post views, comments, revisions, hash lookup
 *   - file proxy with Range support (the session cookie never reaches the browser)
 *   - streaming ZIP (ZIP64-safe, constant memory) for posts, selections and library folders
 *   - server-side download jobs with live SSE progress, resume + SHA-256 verification
 *   - browsable on-disk library of everything saved
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const VERSION = '1.0.0';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_PATH = '/api/v1';
const UA = `pawchive-web/${VERSION} (+personal archival tool)`;

// ===========================================================================
// Config
// ===========================================================================
export function loadConfig(env = process.env) {
  const int = (k, d) => {
    const v = Number.parseInt(env[k] ?? '', 10);
    return Number.isFinite(v) && v >= 0 ? v : d;
  };
  const dataDir = path.resolve(env.DATA_DIR || './data');
  const sessionFile = path.join(dataDir, 'session.txt');
  // A session cookie saved from the web UI (data/session.txt) wins over the env var,
  // so "enter it in the browser" always does what the user expects.
  const normSession = (v) => String(v ?? '').trim().replace(/^session=/i, '').replace(/^["']|["']$/g, '');
  let session = normSession(env.PAWCHIVE_SESSION);
  let sessionSource = session ? 'env' : '';
  try {
    const saved = normSession(fs.readFileSync(sessionFile, 'utf8'));
    if (saved) { session = saved; sessionSource = 'saved'; }
  } catch { /* no saved session yet */ }
  return {
    port: int('PORT', 3000),
    host: env.HOST || '0.0.0.0',
    site: (env.PAWCHIVE_SITE || 'https://pawchive.pw').replace(/\/+$/, ''),
    filesBase: (env.PAWCHIVE_FILES || 'https://file.pawchive.pw').replace(/\/+$/, ''),
    session, sessionSource, sessionFile,
    dataDir,
    libraryDir: path.join(dataDir, 'library'),
    cacheDir: path.join(dataDir, 'cache'),
    authUser: env.AUTH_USER || '',
    authPass: env.AUTH_PASS || '',
    // previews live on their own host; a custom file host is assumed to serve both
    thumbsBase: (env.PAWCHIVE_THUMBS || (/^https:\/\/file\.pawchive\.pw\/*$/.test(env.PAWCHIVE_FILES || 'https://file.pawchive.pw') ? 'https://img.pawchive.pw' : env.PAWCHIVE_FILES)).replace(/\/+$/, ''),
    allowedHosts: String(env.ALLOWED_HOSTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
    notifyUrl: String(env.NOTIFY_URL || '').trim(),
    notifyFormat: String(env.NOTIFY_FORMAT || '').trim().toLowerCase(),
    apiDelayMs: int('API_DELAY_MS', 250),
    workers: Math.max(1, int('WORKERS', 4)),
    maxJobs: Math.max(1, int('MAX_JOBS', 2)),
    maxZipPosts: Math.max(1, int('MAX_ZIP_POSTS', 50)),
    creatorsTtlMs: int('CREATORS_TTL_HOURS', 24) * 3600e3,
    publicDir: path.join(__dirname, 'public'),
    log: env.LOG !== '0',
  };
}

// ===========================================================================
// Small helpers
// ===========================================================================
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
  });

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export class UpstreamError extends HttpError {}

function clientStatus(e) {
  if (e instanceof UpstreamError) {
    const s = e.status;
    return s === 404 || s === 401 || s === 429 || s === 400 ? s : 502;
  }
  return e.status || 500;
}

const BAD_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
/** Safe single path component. */
export function clean(s, max = 100) {
  let t = String(s ?? '').replace(BAD_CHARS, '_').replace(/\s+/g, ' ').trim().replace(/^[ .]+|[ .]+$/g, '');
  t = [...t].slice(0, max).join('').replace(/[ .]+$/g, '');
  return t || 'untitled';
}
/** Safe file name that keeps its extension when truncating. */
export function cleanFilename(name, max = 150) {
  const n = clean(name, 400);
  const dot = n.lastIndexOf('.');
  let stem = n, ext = '';
  if (dot > 0 && n.length - dot <= 11) { stem = n.slice(0, dot); ext = n.slice(dot); }
  stem = [...stem].slice(0, Math.max(1, max - ext.length)).join('').replace(/[ .]+$/g, '') || 'file';
  return stem + ext;
}

export function contentDisposition(type, name) {
  const safe = cleanFilename(name || 'download');
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const star = encodeURIComponent(safe).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${type}; filename="${ascii}"; filename*=UTF-8''${star}`;
}

const EXT_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', svg: 'image/svg+xml', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska',
  mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
  flac: 'audio/flac', aac: 'audio/aac', pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain; charset=utf-8',
  json: 'application/json', html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', ico: 'image/x-icon',
};
const extOf = (name) => { const m = /\.([A-Za-z0-9]{1,10})$/.exec(String(name)); return m ? m[1].toLowerCase() : ''; };
const typeByName = (name) => EXT_TYPES[extOf(name)] || 'application/octet-stream';
/** Only passive media is ever served inline; everything else is forced to download. */
const INLINE_SAFE = /^(image\/(?!svg)|video\/|audio\/)/i;

export function mediaKind(name) {
  const e = extOf(name);
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp'].includes(e)) return 'image';
  if (['mp4', 'webm', 'mkv', 'mov', 'm4v'].includes(e)) return 'video';
  if (['mp3', 'm4a', 'ogg', 'opus', 'wav', 'flac', 'aac'].includes(e)) return 'audio';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz'].includes(e)) return 'archive';
  return 'other';
}

const SEG_OK = /^[^/\\\0]{1,200}$/;
/** Validate a server-side file path into safe segments, or return null. */
export function fileSegments(p) {
  const segs = String(p ?? '').split('/').filter(Boolean);
  if (segs[0] === 'data') segs.shift();
  if (!segs.length || segs.length > 8) return null;
  for (const s of segs) if (s === '.' || s === '..' || !SEG_OK.test(s)) return null;
  return segs;
}
export const fileRoute = (p) => { const s = fileSegments(p); return s ? '/f/' + s.map(encodeURIComponent).join('/') : null; };

export const thumbRoute = (p) => fileRoute(p)?.replace(/^\/f\//, '/t/') ?? null;

// ===========================================================================
// Swagger-driven endpoint discovery (port of the CLI's logic)
// ===========================================================================
export const DEFAULT_PATHS = {
  creators: '/creators',
  recent: '/posts',
  posts: '/{service}/user/{creator}/posts',
  post: '/{service}/user/{creator}/post/{post}',
  revisions: '/{service}/user/{creator}/post/{post}/revisions',
  comments: '/{service}/user/{creator}/post/{post}/comments',
  profile: '/{service}/user/{creator}/profile',
  links: '/{service}/user/{creator}/links',
  tags: '/{service}/user/{creator}/tags',
  announcements: '/{service}/user/{creator}/announcements',
  fancards: '/{service}/user/{creator}/fancards',
  hash: '/search_hash/{hash}',
  favorites: '/account/favorites',
  version: '/app_version',
};
const PH = /\{([^}]+)\}/g;
const tplNorm = (p) => p.replace(PH, '{}');
const tplSig = (p) => p.split('/').filter((s) => s && !s.startsWith('{')).at(-1) ?? '';
const phCount = (p) => (p.match(PH) || []).length;

/** Last-resort matcher: when a path can't be found by shape, match the spec operation's summary. */
export const SUMMARY_HINTS = {
  posts: /creator['’]?s? posts|list of .*posts|posts (of|by|for) (a|the|this) creator/i,
  recent: /recent(ly uploaded|ly posted)? posts/i,
  creators: /\blist (all )?creators?\b/i,
  hash: /\bhash\b/i,
  favorites: /\bfavorites?\b/i,
  version: /git commit|app[ _-]?version/i,
};

/** Parse a JSON object starting at `start` (must be '{'), tolerating strings/escapes. */
export function extractJsonObjectAt(s, start) {
  if (start < 0 || s[start] !== '{') return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { if (--depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

/** Match DEFAULT_PATHS against a Swagger/OpenAPI spec -> {resolved, unresolved, unused}. */
export function discoverPaths(spec) {
  const prefixes = new Set([API_PATH]);
  let base = spec?.basePath || '';
  if (!base && spec?.servers?.[0]?.url) { try { base = new URL(spec.servers[0].url, 'http://x').pathname; } catch { /* ignore */ } }
  if (base.replace(/\/+$/, '')) prefixes.add(base.replace(/\/+$/, ''));
  const strip = (p) => {
    for (const pre of [...prefixes].sort((a, b) => b.length - a.length)) if (p.startsWith(pre + '/')) return p.slice(pre.length);
    return p;
  };
  const specGet = [];
  for (const [p, ops] of Object.entries(spec?.paths || {})) {
    const get = ops && typeof ops === 'object' && Object.keys(ops).find((m) => m.toLowerCase() === 'get');
    if (get) specGet.push({ p: strip(p), summary: String(ops[get]?.summary || '') });
  }
  const exact = new Map(specGet.map((o) => [tplNorm(o.p), o.p]));
  const resolved = {}, unresolved = {};
  for (const [key, tpl] of Object.entries(DEFAULT_PATHS)) {
    const names = [...tpl.matchAll(PH)].map((m) => m[1]);
    let cand = exact.get(tplNorm(tpl));
    let ambiguous = 0;
    if (!cand) {
      const matches = specGet.filter((o) => tplSig(o.p) === tplSig(tpl) && phCount(o.p) === names.length).map((o) => o.p);
      if (matches.length === 1) cand = matches[0];
      else if (matches.length > 1) ambiguous = matches.length;
    }
    // Pawchive serves creator posts at /{service}/user/{creator_id} (no /posts suffix);
    // the summary text is the only reliable way to find it.
    if (!cand && SUMMARY_HINTS[key]) {
      const hits = specGet.filter((o) => SUMMARY_HINTS[key].test(o.summary)).map((o) => o.p);
      if (hits.length === 1) cand = hits[0];
      else if (hits.length > 1 && !ambiguous) ambiguous = hits.length;
    }
    if (!cand) { unresolved[key] = ambiguous ? `ambiguous (${ambiguous} candidates)` : 'no matching GET path in spec'; continue; }
    let i = 0;
    resolved[key] = cand.replace(PH, () => `{${names[i++]}}`);
  }
  const used = new Set(Object.values(resolved).map(tplNorm));
  return { resolved, unresolved, unused: specGet.map((o) => o.p).filter((p) => !used.has(tplNorm(p))).sort() };
}

// ===========================================================================
// Post normalisation
// ===========================================================================
export function unwrapPost(d) {
  if (d && typeof d === 'object' && d.post && typeof d.post === 'object') {
    const p = { ...d.post };
    for (const k of ['attachments', 'previews', 'videos', 'props']) if (k in d && !(p[k]?.length)) p[k] = d[k];
    return p;
  }
  return d && typeof d === 'object' ? d : {};
}
const asList = (d) => {
  if (Array.isArray(d)) return d;
  if (d && typeof d === 'object') for (const k of ['posts', 'results', 'data', 'items']) if (Array.isArray(d[k])) return d[k];
  return [];
};

export function collectFiles(post) {
  const out = [], seen = new Set();
  const add = (kind, name, p) => {
    if (!p || typeof p !== 'string' || seen.has(p)) return;
    seen.add(p);
    const base = p.split('/').pop();
    let nm = String(name || base).trim() || base;
    if (!nm.includes('.') && base.includes('.')) nm += base.slice(base.lastIndexOf('.'));
    out.push({ kind, name: nm, path: p });
  };
  // deferred attachments (Pawchive videos) carry no /data path, only signed temp URLs
  const addRemote = (kind, name, u) => {
    if (!u || typeof u !== 'string' || seen.has(`u:${u}`)) return;
    seen.add(`u:${u}`);
    const base = String(u).split('/').pop() || '';
    let nm = String(name || base).trim() || base || 'video';
    if (!nm.includes('.') && base.includes('.')) nm += base.slice(base.lastIndexOf('.'));
    out.push({ kind, name: nm, path: null, remote: u });
  };
  if (post.file && typeof post.file === 'object') add('file', post.file.name, post.file.path);
  for (const a of Array.isArray(post.attachments) ? post.attachments : []) {
    if (!a || typeof a !== 'object') continue;
    if (a.path) add('attachment', a.name, a.path);
    else if (a.temp_download_url || a.temp_url) addRemote('attachment', a.name, a.temp_download_url || a.temp_url);
  }
  return out;
}

const SHA = /^[0-9a-f]{64}$/;
export function normalizePost(raw, service, creator, { withContent = true } = {}) {
  const post = unwrapPost(raw);
  const files = collectFiles(post).map((f, i) => {
    const stem = f.path ? f.path.split('/').pop().replace(/\.[^.]*$/, '').toLowerCase() : null;
    const url = f.remote ? `/fr/?u=${encodeURIComponent(f.remote)}` : fileRoute(f.path);
    return {
      index: i, kind: f.kind, name: f.name, path: f.path ?? null, url, ext: extOf(f.name), media: mediaKind(f.name),
      thumb: f.path && mediaKind(f.name) === 'image' ? thumbRoute(f.path) : null,
      remote: f.remote ?? null, deferred: !!f.remote,
      sha: stem && SHA.test(stem) ? stem : null,
      download: url ? `${url}${f.remote ? '&' : '?'}dl=1&name=${encodeURIComponent(f.name)}` : null,
    };
  }).filter((f) => f.url);
  const first = files.find((f) => f.media === 'image');
  const thumb = first ? first.thumb ?? first.url : null;
  const out = {
    id: String(post.id ?? ''), service: post.service || service, creator: String(post.user ?? creator),
    title: String(post.title ?? '').trim(), published: post.published ?? null, added: post.added ?? null,
    edited: post.edited ?? null, tags: Array.isArray(post.tags) ? post.tags : [], embed: post.embed && typeof post.embed === 'object' ? post.embed : null,
    files, fileCount: files.length, thumb,
  };
  if (withContent) out.content = typeof post.content === 'string' ? post.content : '';
  return out;
}

// ===========================================================================
// Streaming ZIP writer (store-only, data descriptors, ZIP64 when needed)
// ===========================================================================
const U32 = 0xFFFFFFFF;
function dosDateTime(d) {
  const y = Math.max(1980, d.getFullYear());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
const big = (n) => BigInt(n);

/**
 * entries: sync/async iterable of { name, mtime?: Date, open: async () => ({ size: number|null, body: AsyncIterable<Uint8Array> }) }
 * `open` may throw -> entry is skipped and onSkip(entry, err) is called.
 * Constant memory: bytes are streamed through and CRC'd on the fly.
 */
export async function* zipStream(entries, { forceZip64 = false, onSkip } = {}) {
  let offset = 0;
  const central = [];
  const emit = (b) => { offset += b.length; return b; };
  for await (const entry of entries) {
    let opened;
    try { opened = await entry.open(); } catch (e) { onSkip?.(entry, e); continue; }
    const name = Buffer.from(entry.name, 'utf8');
    const dt = dosDateTime(entry.mtime instanceof Date ? entry.mtime : new Date());
    const bigSize = forceZip64 || opened.size == null || opened.size >= U32;
    const bigOff = offset >= U32;
    const localOffset = offset;

    const extra = bigSize ? Buffer.alloc(20) : Buffer.alloc(0);
    if (bigSize) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(16, 2); }
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(bigSize ? 45 : 20, 4);
    lh.writeUInt16LE(0x0808, 6);                 // bit 3: data descriptor, bit 11: UTF-8 names
    lh.writeUInt16LE(0, 8);                      // method: store
    lh.writeUInt16LE(dt.time, 10); lh.writeUInt16LE(dt.date, 12);
    lh.writeUInt32LE(bigSize ? U32 : 0, 18); lh.writeUInt32LE(bigSize ? U32 : 0, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(extra.length, 28);
    yield emit(lh); yield emit(name);
    if (extra.length) yield emit(extra);

    let crc = 0, size = 0;
    for await (const chunk of opened.body) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      crc = zlib.crc32(b, crc);
      size += b.length;
      yield emit(b);
    }
    if (!bigSize && size >= U32) throw new Error(`entry ${entry.name} exceeded its declared size`);

    const dd = Buffer.alloc(bigSize ? 24 : 16);
    dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc >>> 0, 4);
    if (bigSize) { dd.writeBigUInt64LE(big(size), 8); dd.writeBigUInt64LE(big(size), 16); }
    else { dd.writeUInt32LE(size, 8); dd.writeUInt32LE(size, 12); }
    yield emit(dd);
    central.push({ name, dt, crc: crc >>> 0, size, bigSize, bigOff, localOffset });
  }

  const cdStart = offset;
  for (const e of central) {
    const parts = [];
    if (e.bigSize) { const b = Buffer.alloc(16); b.writeBigUInt64LE(big(e.size), 0); b.writeBigUInt64LE(big(e.size), 8); parts.push(b); }
    if (e.bigOff) { const b = Buffer.alloc(8); b.writeBigUInt64LE(big(e.localOffset), 0); parts.push(b); }
    let extra = Buffer.alloc(0);
    if (parts.length) {
      const body = Buffer.concat(parts);
      extra = Buffer.alloc(4 + body.length);
      extra.writeUInt16LE(1, 0); extra.writeUInt16LE(body.length, 2); body.copy(extra, 4);
    }
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(45, 4);
    ch.writeUInt16LE(e.bigSize || e.bigOff ? 45 : 20, 6);
    ch.writeUInt16LE(0x0808, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(e.dt.time, 12); ch.writeUInt16LE(e.dt.date, 14);
    ch.writeUInt32LE(e.crc, 16);
    ch.writeUInt32LE(e.bigSize ? U32 : e.size, 20); ch.writeUInt32LE(e.bigSize ? U32 : e.size, 24);
    ch.writeUInt16LE(e.name.length, 28); ch.writeUInt16LE(extra.length, 30);
    ch.writeUInt32LE(e.bigOff ? U32 : e.localOffset, 42);
    yield emit(ch); yield emit(e.name);
    if (extra.length) yield emit(extra);
  }
  const cdSize = offset - cdStart;
  const zip64End = forceZip64 || central.length >= 0xFFFF || cdStart >= U32 || cdSize >= U32;
  if (zip64End) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0); z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12); z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(big(central.length), 24); z.writeBigUInt64LE(big(central.length), 32);
    z.writeBigUInt64LE(big(cdSize), 40); z.writeBigUInt64LE(big(cdStart), 48);
    const zPos = offset;
    yield emit(z);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(big(zPos), 8); loc.writeUInt32LE(1, 16);
    yield emit(loc);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Math.min(central.length, 0xFFFF), 8); eocd.writeUInt16LE(Math.min(central.length, 0xFFFF), 10);
  eocd.writeUInt32LE(zip64End ? U32 : cdSize, 12); eocd.writeUInt32LE(zip64End ? U32 : cdStart, 16);
  if (zip64End) { eocd.writeUInt16LE(0xFFFF, 8); eocd.writeUInt16LE(0xFFFF, 10); }
  yield emit(eocd);
}

const bufferEntry = (name, data, mtime) => {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  return { name, mtime, open: async () => ({ size: b.length, body: [b] }) };
};

// ===========================================================================
// Upstream API client
// ===========================================================================
export class Upstream {
  constructor(cfg, fetchImpl = globalThis.fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.base = cfg.site + API_PATH;
    this.paths = { ...DEFAULT_PATHS };
    this.discovered = false;
    this.nextAt = 0;
    this.expired = false;
    this.onAuth = null;
    this.cache = new Map();
    this.altAccept = false;
    this.pageMax = 0;
    this.spec = null;
    this.specFetched = 0;
    this.specFile = path.join(cfg.cacheDir, 'spec.json');
    try {
      const rec = JSON.parse(fs.readFileSync(this.specFile, 'utf8'));
      if (rec.site === cfg.site && Date.now() - rec.fetched < 7 * 864e5) {
        this.spec = rec.spec; this.specFetched = rec.fetched; this.applySpec(rec.spec); this.discovered = true;
      }
    } catch { /* no cache yet */ }
  }

  applySpec(spec) { this.paths = { ...DEFAULT_PATHS, ...discoverPaths(spec).resolved }; }

  async fetchSpec() {
    const r = await this.fetch(this.cfg.site + '/api/swagger_schema', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new UpstreamError(r.status, `swagger_schema HTTP ${r.status}`);
    const text = await r.text();
    // The endpoint may return plain JSON, or the Swagger UI HTML page with the spec
    // embedded as `var swagger_spec = {...};` (pawchive.pw does the latter).
    let spec = null;
    try { spec = JSON.parse(text); } catch { /* not raw JSON */ }
    if (!spec || typeof spec !== 'object') {
      const m = /var\s+swagger_spec\s*=\s*/.exec(text);
      if (m) spec = extractJsonObjectAt(text, m.index + m[0].length);
    }
    if ((!spec || typeof spec !== 'object' || !spec.paths)) {
      // last resort: any inline JSON object that declares a "paths" map
      const i = text.indexOf('"paths"');
      if (i !== -1) spec = extractJsonObjectAt(text, text.lastIndexOf('{', i));
    }
    if (!spec || typeof spec !== 'object' || !spec.paths) {
      throw new UpstreamError(502, 'no Swagger/OpenAPI spec found at swagger_schema (neither JSON nor an embedded swagger_spec)');
    }
    this.spec = spec; this.specFetched = Date.now();
    await fsp.mkdir(this.cfg.cacheDir, { recursive: true });
    await fsp.writeFile(this.specFile, JSON.stringify({ site: this.cfg.site, fetched: this.specFetched, spec }));
    return spec;
  }

  async checkSpec(refresh = false) {
    if (refresh || !this.spec) { const spec = await this.fetchSpec(); this.applySpec(spec); this.discovered = true; }
    return { ...discoverPaths(this.spec), defaults: DEFAULT_PATHS, current: this.paths, fetchedAt: this.specFetched };
  }

  async throttle(signal) {
    const now = Date.now(), at = Math.max(now, this.nextAt);
    this.nextAt = at + this.cfg.apiDelayMs;
    if (at > now) await sleep(at - now, signal);
  }

  headers() {
    const h = { 'User-Agent': UA, Accept: this.altAccept ? 'text/css' : 'application/json' };
    if (this.cfg.session) h.Cookie = `session=${this.cfg.session}`;
    return h;
  }

  /** Install a new session cookie and drop cached responses tied to the old one. */
  setSession(value) {
    this.cfg.session = value;
    this.cache.clear();
    this.setExpired(false);
  }

  /** Track whether pawchive is rejecting the session cookie we hold. */
  setExpired(v) {
    if (this.expired === v) return;
    this.expired = v;
    this.onAuth?.(v);
  }

  remember(url, val, ttl) {
    if (this.cache.size > 400) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(url, { exp: Date.now() + ttl, val });
  }

  async get(p, params, { ttl = 0, signal, timeout = 30000, retries = 3 } = {}) {
    const qs = params ? new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString() : '';
    const url = this.base + p + (qs ? `?${qs}` : '');
    if (ttl) { const hit = this.cache.get(url); if (hit && hit.exp > Date.now()) return hit.val; }
    let last = 'unknown error';
    for (let attempt = 0; attempt <= retries; attempt++) {
      const more = attempt < retries;                       // never sleep after the final attempt
      await this.throttle(signal);
      let r;
      try {
        r = await this.fetch(url, { headers: this.headers(), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) });
      } catch (e) {
        if (signal?.aborted) throw e;
        last = `network error: ${e.cause?.code || e.message}`;
        if (more) await sleep(Math.min(2 ** attempt * 1000, 15000), signal);
        continue;
      }
      if (r.status === 200) {
        let val;
        try { val = await r.json(); } catch {
          if (!this.altAccept) { this.altAccept = true; continue; }
          throw new UpstreamError(502, 'non-JSON response from the API');
        }
        if (ttl) this.remember(url, val, ttl);
        if (p === this.paths.favorites) this.setExpired(false);       // only account calls prove the cookie works
        return val;
      }
      await r.body?.cancel().catch(() => {});
      if ((r.status === 403 || r.status === 406) && !this.altAccept) { this.altAccept = true; continue; }
      if (r.status === 429 || r.status >= 500) {
        last = `HTTP ${r.status}`;
        const ra = Number(r.headers.get('retry-after'));
        if (more) await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : Math.min(2 ** attempt * 1500, 30000), signal);
        continue;
      }
      if (r.status === 401) {
        if (this.cfg.session) this.setExpired(true);
        throw new UpstreamError(401, 'This endpoint needs a Pawchive session cookie (set PAWCHIVE_SESSION).');
      }
      if (r.status === 404) throw new UpstreamError(404, `not found: ${p}`);
      throw new UpstreamError(r.status, `upstream HTTP ${r.status} for ${p}`);
    }
    throw new UpstreamError(502, `giving up on ${p}: ${last}`);
  }

  /** GET a named endpoint; on the first 404, consult the live spec and retry if the path differs. */
  async k(key, params, vars = {}, opts = {}) {
    const build = () => this.paths[key].replace(PH, (_, n) => encodeURIComponent(vars[n] ?? ''));
    const p = build();
    try { return await this.get(p, params, opts); } catch (e) {
      if (e.status === 404 && !this.discovered) {
        this.discovered = true;
        try { this.applySpec(await this.fetchSpec()); } catch { throw e; }
        const np = build();
        if (np !== p) return this.get(np, params, opts);
      }
      throw e;
    }
  }

  favorites(type, { fresh = false } = {}) { return this.k('favorites', type ? { type } : null, {}, { ttl: fresh ? 0 : 60000 }); }
  creators() { return this.k('creators', null, {}, { timeout: 180000 }); }
  async posts(service, creator, { o = 0, q, tag, fresh = false } = {}) {
    const list = asList(await this.k('posts', { o, q, tag }, { service, creator }, { ttl: fresh ? 0 : 60000 }));
    this.pageMax = Math.max(this.pageMax, list.length);
    return list;
  }
  post(service, creator, post) { return this.k('post', null, { service, creator, post }, { ttl: 300000 }).then(unwrapPost); }
  comments(service, creator, post) { return this.k('comments', null, { service, creator, post }, { ttl: 120000 }); }
  revisions(service, creator, post) { return this.k('revisions', null, { service, creator, post }, { ttl: 120000 }); }
  // optional side-panels: one retry only, so a flaky extra endpoint can't stall the page
  info(what, service, creator) { return this.k(what, null, { service, creator }, { ttl: 600000, retries: what === 'profile' ? 3 : 1 }); }
  hash(h) { return this.k('hash', null, { hash: h }, { ttl: 600000 }); }
}

// ===========================================================================
// Creator index (cached, searchable)
// ===========================================================================
class CreatorIndex {
  constructor(ctx) {
    this.ctx = ctx; this.rows = []; this.services = []; this.loadedAt = 0; this.stale = false; this.loading = null;
    this.file = path.join(ctx.cfg.cacheDir, 'creators.json');
  }
  set(data, at) {
    const arr = Array.isArray(data) ? data : asList(data);
    this.rows = arr.filter((r) => r && r.id != null && r.service).map((r) => {
      const name = String(r.name ?? '');
      return { service: String(r.service), id: String(r.id), name, favorited: Number(r.favorited) || 0, updated: r.updated ?? null, _l: name.toLowerCase() };
    }).sort((a, b) => b.favorited - a.favorited);
    const counts = new Map();
    for (const r of this.rows) counts.set(r.service, (counts.get(r.service) || 0) + 1);
    this.services = [...counts].map(([service, count]) => ({ service, count })).sort((a, b) => b.count - a.count);
    this.loadedAt = at; this.stale = false;
  }
  async ensure(refresh = false) {
    if (!refresh && this.rows.length && Date.now() - this.loadedAt < this.ctx.cfg.creatorsTtlMs) return;
    this.loading ??= this.load(refresh).finally(() => { this.loading = null; });
    await this.loading;
  }
  async load(refresh) {
    const ttl = this.ctx.cfg.creatorsTtlMs;
    if (!refresh) {
      try {
        const st = await fsp.stat(this.file);
        if (Date.now() - st.mtimeMs < ttl) { this.set(JSON.parse(await fsp.readFile(this.file, 'utf8')), st.mtimeMs); return; }
      } catch { /* fall through */ }
    }
    try {
      const data = await this.ctx.upstream.creators();
      await fsp.mkdir(this.ctx.cfg.cacheDir, { recursive: true });
      const tmp = this.file + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(data));
      await fsp.rename(tmp, this.file);
      this.set(data, Date.now());
    } catch (e) {
      if (this.rows.length) { this.stale = true; return; }
      try { const st = await fsp.stat(this.file); this.set(JSON.parse(await fsp.readFile(this.file, 'utf8')), st.mtimeMs); this.stale = true; return; } catch { /* no stale copy */ }
      throw e;
    }
  }
  query({ q = '', service = '', limit = 48, offset = 0 }) {
    const ql = q.trim().toLowerCase();
    const exact = [], prefix = [], inner = [];
    for (const r of this.rows) {
      if (service && r.service !== service) continue;
      if (!ql) { inner.push(r); continue; }
      if (r.id.toLowerCase() === ql || r._l === ql) exact.push(r);
      else if (r._l.startsWith(ql)) prefix.push(r);
      else if (r._l.includes(ql)) inner.push(r);
    }
    const all = exact.concat(prefix, inner);
    return { total: all.length, items: all.slice(offset, offset + limit).map(({ _l, ...r }) => r) };
  }
}

// ===========================================================================
// State + jobs
// ===========================================================================
class State {
  constructor(file) {
    this.file = file; this.data = { done: {}, jobs: [] }; this.timer = null;
    try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); this.data = { done: d.done || {}, jobs: d.jobs || [] }; } catch { /* fresh */ }
  }
  record(k) { const r = Object.hasOwn(this.data.done, k) ? this.data.done[k] : null; return r && typeof r === 'object' && Array.isArray(r.files) ? r : null; }
  /**
   * True only if an earlier run covered the requested file types AND every file it wrote is still there.
   * Entries written by older versions (a bare timestamp) are never trusted here: the post is re-checked once,
   * which only downloads what is actually missing.
   */
  isSaved(k, root, { exts, meta } = {}) {
    const r = this.record(k);
    if (!r) return false;
    if (r.ext && (!exts || [...exts].some((e) => !r.ext.includes(e)))) return false;
    if (meta && !r.files.some((f) => f.endsWith('/post.json'))) return false;
    return r.files.every((f) => fs.existsSync(path.join(root, f)));
  }
  markSaved(k, root, files, exts) {
    const old = this.record(k);
    const kept = old ? old.files.filter((f) => fs.existsSync(path.join(root, f))) : [];
    const oldStillWhole = old && kept.length === old.files.length;
    let ext = exts ? [...exts] : null;
    if (oldStillWhole) ext = ext && old.ext ? [...new Set([...old.ext, ...ext])] : null;
    this.data.done[k] = { at: new Date().toISOString(), ext, files: [...new Set([...kept, ...files])] };
    this.save();
  }
  /** Post ids shown as "saved": the whole post is on disk. */
  savedFor(prefix, root, creatorDirs) {
    let legacy = null;
    const out = [];
    for (const k of Object.keys(this.data.done)) {
      if (!k.startsWith(prefix)) continue;
      const id = k.slice(prefix.length);
      const r = this.record(k);
      if (r) { if (!r.ext && r.files.every((f) => fs.existsSync(path.join(root, f)))) out.push(id); continue; }
      legacy ??= creatorDirs().flatMap((d) => { try { return fs.readdirSync(d); } catch { return []; } });
      if (legacy.some((n) => n.split('_')[1] === id)) out.push(id);
    }
    return out;
  }
  save() { this.timer ??= setTimeout(() => { this.timer = null; this.flush(); }, 500); this.timer.unref?.(); }
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch { /* best effort */ }
  }
}

class Semaphore {
  constructor(n) { this.n = n; this.q = []; }
  async run(fn) {
    if (this.n <= 0) await new Promise((r) => this.q.push(r)); else this.n--;
    try { return await fn(); } finally { const next = this.q.shift(); if (next) next(); else this.n++; }
  }
}

async function fetchUrlUpstream(ctx, url, { headers = {}, signal, retries = 2 } = {}) {
  let last;
  for (let a = 0; a <= retries; a++) {
    try {
      const r = await ctx.fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal, redirect: 'follow' });
      if (r.status === 429 || r.status >= 500) {
        last = new UpstreamError(r.status, `upstream HTTP ${r.status}`);
        await r.body?.cancel().catch(() => {});
        if (a < retries) await sleep(Math.min(2 ** a * 1000, 8000), signal);
        continue;
      }
      return r;
    } catch (e) {
      if (signal?.aborted) throw e;
      last = e;
      if (a < retries) await sleep(Math.min(2 ** a * 500, 4000), signal);
    }
  }
  throw last instanceof Error ? last : new UpstreamError(502, 'upstream unreachable');
}

async function fetchFileUpstream(ctx, segments, opts = {}) {
  return fetchUrlUpstream(ctx, `${ctx.cfg.filesBase}/data/${segments.map(encodeURIComponent).join('/')}`, opts);
}

/** Resumable download of one file (local /data path or signed remote URL). */
async function downloadToFile(ctx, f, dest, { signal, onBytes, onStart }) {
  try { const st = await fsp.stat(dest); if (st.size > 0) return { status: 'skipped', bytes: 0 }; } catch { /* not there yet */ }
  const stem = f.path ? f.path.split('/').pop().replace(/\.[^.]*$/, '').toLowerCase() : null;
  const segs = f.path ? fileSegments(f.path) : null;
  if (f.path && !segs) return { status: 'failed', bytes: 0, detail: 'invalid file path' };
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const part = dest + '.part';
  let detail = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    signal?.throwIfAborted();
    let have = 0;
    if (segs) { try { have = (await fsp.stat(part)).size; } catch { /* no partial */ } }
    let r;
    try {
      r = f.remote
        ? await fetchUrlUpstream(ctx, f.remote, { signal, retries: 1 })
        : await fetchFileUpstream(ctx, segs, { headers: have ? { Range: `bytes=${have}-` } : {}, signal, retries: 1 });
    } catch (e) { if (signal?.aborted) throw e; detail = e.message; if (attempt < 3) await sleep(Math.min(2 ** attempt * 800, 8000), signal); continue; }
    if (r.status === 404) { await r.body?.cancel().catch(() => {}); return { status: 'missing', bytes: 0, detail: '404' }; }
    if (r.status === 416) { await r.body?.cancel().catch(() => {}); await fsp.rm(part, { force: true }); detail = 'range rejected'; continue; }
    if (r.status !== 200 && r.status !== 206) { await r.body?.cancel().catch(() => {}); detail = `HTTP ${r.status}`; await sleep(Math.min(2 ** attempt * 800, 8000), signal); continue; }
    if (r.status === 200) have = 0;
    const len = r.headers.get('content-length');
    const expected = len && /^\d+$/.test(len) ? Number(len) + have : null;
    onStart?.(expected, have);
    const ws = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
    ws.on('error', () => {});
    let written = 0;
    try {
      for await (const chunk of r.body) {
        signal?.throwIfAborted();
        if (!ws.write(chunk)) await once(ws, 'drain');
        written += chunk.length; onBytes?.(chunk.length);
      }
    } catch (e) {
      ws.destroy();
      if (signal?.aborted) throw e;
      detail = e.message; continue;
    }
    await new Promise((res) => ws.end(res));
    const size = (await fsp.stat(part)).size;
    if (expected != null && size !== expected) { detail = `incomplete (${size}/${expected})`; continue; }
    if (ctx.verify !== false && stem && SHA.test(stem) && size > 0) {
      if ((await sha256File(part)) !== stem) { await fsp.rm(part, { force: true }); detail = 'sha256 mismatch'; continue; }
    }
    await fsp.rename(part, dest);
    return { status: 'ok', bytes: written };
  }
  return { status: 'failed', bytes: 0, detail };
}

async function sha256File(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

const FINISHED = ['done', 'failed', 'cancelled'];
function makeJob(data, spec) {
  return {
    ...data, spec, active: new Map(), ac: new AbortController(),
    toJSON() {
      const { spec: _s, ac: _a, active, toJSON: _t, ...rest } = this;
      return { ...rest, retryable: !!_s && (rest.failedPosts?.length > 0 || rest.status === 'failed'), active: [...active.values()].slice(0, 4) };
    },
  };
}
const freshCounters = () => ({ startedAt: null, finishedAt: null, posts: { total: 0, done: 0, skipped: 0 },
  files: { total: 0, done: 0, skipped: 0, failed: 0, missing: 0 }, bytes: 0, errors: [], failedPosts: [], dir: null });

class JobManager {
  constructor(ctx) {
    this.ctx = ctx; this.jobs = []; this.running = 0; this.sem = new Semaphore(ctx.cfg.workers); this.clients = new Set();
    this.dirty = false; this.seq = 0; this.stopping = false;
    for (const { spec, ...j } of ctx.state.data.jobs) {
      // unfinished jobs go back in the queue; files already on disk are skipped, partial ones resume
      const again = spec && !FINISHED.includes(j.status);
      this.jobs.push(makeJob(again ? { ...j, ...freshCounters(), status: 'queued' } : { ...j, restored: true },
        again ? { ...spec, resumed: true } : spec));
    }
    this.ticker = setInterval(() => { if (this.dirty && this.clients.size) this.broadcast(); }, 400);
    this.ticker.unref?.();
    this.ping = setInterval(() => { for (const c of this.clients) c.write(': ping\n\n'); }, 15000);
    this.ping.unref?.();
  }
  snapshot() { return this.jobs.slice(-30).map((j) => j.toJSON()); }
  broadcast() {
    this.dirty = false;
    const msg = `event: jobs\ndata: ${JSON.stringify(this.snapshot())}\n\n`;
    for (const c of this.clients) c.write(msg);
  }
  touch() { this.dirty = true; }

  create(spec) {
    const n = spec.postIds?.length;
    const job = makeJob({
      id: `${Date.now().toString(36)}${(this.seq++).toString(36)}`,
      label: `${n ? `${n} post(s)` : 'all posts'}${spec.auto ? ' (auto)' : ''}`,
      status: 'queued', service: spec.service, creator: spec.creator, creatorName: spec.creatorName || spec.creator,
      createdAt: Date.now(), ...freshCounters(),
    }, spec);
    this.jobs.push(job);
    this.persist();
    this.touch();
    this.pump();
    return job;
  }
  get(id) { return this.jobs.find((j) => j.id === id); }
  cancel(id) {
    const j = this.get(id);
    if (!j) return null;
    if (j.status === 'queued') { j.status = 'cancelled'; j.finishedAt = Date.now(); this.persist(); }
    else if (j.status === 'running') j.ac.abort(new Error('cancelled'));
    this.touch();
    return j;
  }
  /** Queue another run for just the posts that failed (or the whole job if it died before reaching any). */
  retry(id) {
    const j = this.get(id);
    if (!j) throw new HttpError(404, 'no such job');
    if (!FINISHED.includes(j.status) || !j.toJSON().retryable) throw new HttpError(409, 'nothing to retry');
    const { resumed: _r, stopAfterKnown: _k, ...spec } = j.spec;
    const next = this.create({ ...spec, creatorName: j.creatorName, ...(j.failedPosts?.length ? { postIds: [...j.failedPosts] } : {}) });
    j.failedPosts = []; j.spec = null;
    this.persist();
    return next;
  }
  clear() { this.jobs = this.jobs.filter((j) => !FINISHED.includes(j.status)); this.persist(); this.touch(); }
  persist() {
    const keep = [...this.jobs.filter((j) => FINISHED.includes(j.status)).slice(-20), ...this.jobs.filter((j) => !FINISHED.includes(j.status))];
    this.ctx.state.data.jobs = keep.map((j) => { const { active: _a, retryable: _r, ...d } = j.toJSON(); return { ...d, spec: j.spec }; });
    this.ctx.state.save();
  }
  /** Save the queue as it stands, then stop the workers without recording them as cancelled. */
  shutdown() {
    this.persist();
    this.stopping = true;
    for (const j of this.jobs) if (j.status === 'running') j.ac.abort(new Error('shutdown'));
    clearInterval(this.ticker); clearInterval(this.ping);
  }
  pump() {
    while (!this.stopping && this.running < this.ctx.cfg.maxJobs) {
      const next = this.jobs.find((j) => j.status === 'queued');
      if (!next) return;
      this.running++;
      next.status = 'running'; next.startedAt = Date.now();
      this.run(next).catch((e) => {
        if (next.ac.signal.aborted) next.status = 'cancelled';
        else { next.errors.push(String(e.message || e)); next.status = 'failed'; }
      })
        .finally(() => {
          this.running--;
          if (this.stopping) return;
          if (next.status === 'running') next.status = next.files.failed ? 'failed' : 'done';
          next.finishedAt = Date.now(); next.active.clear();
          this.persist(); this.touch(); this.broadcast(); this.pump();
        });
    }
  }

  async run(job) {
    const { ctx } = this, { spec } = job, signal = job.ac.signal;
    try { const prof = await ctx.upstream.info('profile', spec.service, spec.creator); if (prof?.name) job.creatorName = String(prof.name); } catch { /* name is cosmetic */ }
    const creatorDir = path.join(ctx.cfg.libraryDir, clean(spec.service), clean(`${job.creatorName} [${spec.creator}]`, 110));
    job.dir = path.relative(ctx.cfg.libraryDir, creatorDir).split(path.sep).join('/');
    const exts = spec.ext?.length ? new Set(spec.ext.map((e) => String(e).toLowerCase().replace(/^\./, ''))) : null;
    const since = spec.since ? new Date(spec.since) : null, until = spec.until ? new Date(`${spec.until}T23:59:59`) : null;

    async function* source() {
      if (spec.postIds?.length) {
        for (const id of spec.postIds) { signal.throwIfAborted(); yield { id: String(id), explicit: true }; }
        return;
      }
      let off = 0;
      for (;;) {
        signal.throwIfAborted();
        const page = await ctx.upstream.posts(spec.service, spec.creator, { o: off, q: spec.query });
        if (!page.length) return;
        for (const p of page) yield p;
        off += page.length;
      }
    }

    let count = 0, known = 0;
    const root = ctx.cfg.libraryDir;
    const rel = (p) => path.relative(root, p).split(path.sep).join('/');
    // a resumed job would mistake its own earlier work for the "already saved" stop marker
    const stopAfter = spec.resumed ? 0 : spec.stopAfterKnown;
    for await (const raw of source()) {
      signal.throwIfAborted();
      const pub = raw.published ? new Date(raw.published) : null;
      if (!raw.explicit && since && pub && pub < since && !spec.query) break;
      if (!raw.explicit && ((since && pub && pub < since) || (until && pub && pub > until))) continue;
      const key = `${spec.service}/${spec.creator}/${raw.id}`;
      if (!spec.force && ctx.state.isSaved(key, root, { exts, meta: spec.includeMeta })) {
        job.posts.skipped++; job.posts.total++; this.touch();
        if (!raw.explicit && stopAfter && ++known >= stopAfter) break;
        if (!raw.explicit && spec.resumed && spec.maxPosts && ++count >= spec.maxPosts) break;
        continue;
      }
      let post;
      try { post = normalizePost(await ctx.upstream.post(spec.service, spec.creator, raw.id), spec.service, spec.creator); }
      catch (e) { if (signal.aborted) throw e; job.errors.push(`post ${raw.id}: ${e.message}`); job.failedPosts.push(String(raw.id)); job.files.failed++; job.posts.total++; this.touch(); continue; }
      // number by position in the whole post, so filtered and full downloads name a file the same way
      const files = post.files.map((f, n) => ({ ...f, n })).filter((f) => !exts || exts.has(f.ext));
      const d = post.published ? new Date(post.published) : null;
      const date = d && !Number.isNaN(+d) ? d.toISOString().slice(0, 10) : '0000-00-00';
      const postDir = path.join(creatorDir, clean(`${date}_${post.id}_${post.title || 'untitled'}`, 140));
      job.posts.total++; job.files.total += files.length; this.touch();
      const written = [];
      if (spec.includeMeta) {
        await fsp.mkdir(postDir, { recursive: true });
        await fsp.writeFile(path.join(postDir, 'post.json'), JSON.stringify({ ...post, files: undefined }, null, 2));
        written.push(rel(path.join(postDir, 'post.json')));
        if (post.content.trim()) { await fsp.writeFile(path.join(postDir, 'content.html'), post.content); written.push(rel(path.join(postDir, 'content.html'))); }
      }
      const results = await Promise.all(files.map((f) => this.sem.run(async () => {
        const dest = path.join(postDir, cleanFilename(`${String(f.n + 1).padStart(3, '0')}_${f.name}`));
        const act = { name: f.name, got: 0, total: null };
        const key2 = `${job.id}:${dest}`;
        job.active.set(key2, act);
        try {
          const r = await downloadToFile(ctx, f, dest, {
            signal, onStart: (t, have) => { act.total = t; act.got = have; },
            onBytes: (n) => { act.got += n; job.bytes += n; this.touch(); },
          });
          if (r.status === 'ok' || r.status === 'skipped') written.push(rel(dest));
          if (r.status === 'ok') job.files.done++;
          else if (r.status === 'skipped') job.files.skipped++;
          else if (r.status === 'missing') { job.files.missing++; job.errors.push(`${f.name}: 404 on file host`); }
          else { job.files.failed++; job.errors.push(`${f.name}: ${r.detail}`); }
          return r.status;
        } finally { job.active.delete(key2); this.touch(); }
      })));
      const whole = results.every((s) => s === 'ok' || s === 'skipped');
      if (whole) { ctx.state.markSaved(key, root, written, exts); job.posts.done++; }
      else job.failedPosts.push(String(raw.id));
      this.touch();
      // nothing needed downloading: counts towards "stop after N already saved"
      known = whole && results.every((s) => s === 'skipped') ? known + 1 : 0;
      if (!raw.explicit && stopAfter && known >= stopAfter) break;
      if (!raw.explicit && spec.maxPosts && ++count >= spec.maxPosts) break;
    }
    job.errors = job.errors.slice(-15);
  }
}

// ===========================================================================
// Favorites watch: poll account favorites on an interval, flag newly favourited
// posts and favourited creators with new uploads, until the user dismisses them.
// ===========================================================================
const FAV_TS_KEYS = ['updated', 'last_imported', 'added', 'edited', 'published', 'indexed'];
/** Best "how fresh is this favorite" timestamp in ms (string ISO or epoch s/ms), else 0. */
export function favTs(x) {
  for (const k of FAV_TS_KEYS) {
    const v = x?.[k];
    if (typeof v === 'number' && Number.isFinite(v)) { if (v > 1e12) return v; if (v > 1e9) return v * 1000; }
    if (typeof v === 'string' && v) { const t = Date.parse(v); if (Number.isFinite(t)) return t; }
  }
  return 0;
}
/** Stable identity of a favorite: service/user/id when we know them, bare id otherwise. */
export function favKey(x) {
  if (!x || typeof x !== 'object' || x.id == null) return null;
  const owner = x.user ?? x.creator;
  return x.service != null && owner != null ? `${x.service}/${owner}/${x.id}` : String(x.id);
}
/** Identity of a favourited creator (they have no owner id, so favKey would drop the service). */
export const creatorKey = (x) => (x && typeof x === 'object' && x.id != null && x.service != null ? `${x.service}/${x.id}` : null);
const FAV_INTERVAL = { min: 60, max: 7 * 86400, def: 300 };
const clampInterval = (n) => (Number.isFinite(n) ? Math.min(FAV_INTERVAL.max, Math.max(FAV_INTERVAL.min, Math.round(n))) : FAV_INTERVAL.def);

const INDEX_PER_CHECK = 40;      // creators whose current posts are recorded per check
const SCAN_PAGES = 5;            // how far back to look for new posts
const KNOWN_MAX = 500;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(-2000) : []);

/**
 * Which ids on the newest pages were not there before. Unknown ids listed after the last known one are
 * ignored: they are older posts that moved up (for example after a deletion), not new uploads.
 */
export function newPostIds(listed, known) {
  const had = new Set(known);
  let last = -1;
  listed.forEach((id, i) => { if (had.has(id)) last = i; });
  return (last < 0 ? listed : listed.slice(0, last)).filter((id) => !had.has(id));
}

export class FavoritesWatch {
  constructor(ctx) {
    this.ctx = ctx;
    this.file = path.join(ctx.cfg.dataDir, 'favorites_watch.json');
    let d = {};
    try { d = obj(JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch { /* fresh */ }
    this.data = {
      enabled: !!d.enabled, intervalSec: clampInterval(d.intervalSec),
      seen: obj(d.seen), newIds: strings(d.newIds),
      creators: obj(d.creators), newCreatorIds: strings(d.newCreatorIds),     // update-time baseline / flagged creators
      known: obj(d.known), newPosts: obj(d.newPosts), auto: obj(d.auto),      // post ids per creator / opted-in creators
      lastCheck: typeof d.lastCheck === 'string' ? d.lastCheck : null,
      lastError: typeof d.lastError === 'string' ? d.lastError : null,
      notifyError: null,
    };
    this.timer = null; this.checking = false; this.pending = 0;
    ctx.upstream.onAuth = (expired) => {
      this.broadcast();
      if (expired) this.notify('Pawchive session expired', 'Paste a new session cookie in pawchive-web. The favorites monitor cannot run until you do.').catch(() => {});
    };
    if (this.data.enabled) this.schedule(15000);
  }
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch { /* best effort */ }
  }
  status() {
    const { creators: _c, known: _k, ...d } = this.data;                     // baselines stay server-side
    return {
      ...d, newIds: [...d.newIds], newCreatorIds: [...d.newCreatorIds], newCount: d.newIds.length + d.newCreatorIds.length,
      pendingIndex: this.pending, notifyConfigured: !!this.ctx.cfg.notifyUrl,
      sessionProblem: this.ctx.upstream.expired ? 'expired' : (d.enabled && !this.ctx.cfg.session ? 'missing' : null),
    };
  }
  isNew(key) { return !!key && this.data.newIds.includes(key); }
  isNewCreator(key) { return !!key && this.data.newCreatorIds.includes(key); }

  schedule(ms) {
    clearTimeout(this.timer);
    if (!this.data.enabled) return;
    this.timer = setTimeout(() => this.check().catch(() => {}), ms ?? this.data.intervalSec * 1000);
    this.timer.unref?.();
  }

  /** Turn the watcher on/off / change its interval. Enabling only schedules; the first check runs on the interval or via "check now". */
  configure({ enabled, intervalSec } = {}) {
    if (typeof enabled === 'boolean') this.data.enabled = enabled;
    if (intervalSec !== undefined) this.data.intervalSec = clampInterval(Number(intervalSec));
    this.save();
    if (this.data.enabled) this.schedule(this.data.intervalSec * 1000);
    else clearTimeout(this.timer);
    return this.status();
  }

  /** Opt a creator in or out of automatic downloading. Opting in records today's posts so only later ones are fetched. */
  async setAuto(service, id, enabled) {
    const key = `${service}/${id}`;
    if (!enabled) delete this.data.auto[key];
    else {
      if (!this.data.known[key]) {
        this.data.known[key] = (await this.ctx.upstream.posts(service, id, { fresh: true })).map((p) => String(p.id));
      }
      this.data.auto[key] = true;
    }
    this.save();
    return this.status();
  }

  async listPosts(service, id, known) {
    const had = new Set(known), ids = [];
    for (let page = 0, o = 0; page < SCAN_PAGES; page++) {
      const list = await this.ctx.upstream.posts(service, id, { o, fresh: true });
      if (!list.length) break;
      ids.push(...list.map((p) => String(p.id)));
      if (!known || !had.size || list.some((p) => had.has(String(p.id)))) break;
      o += list.length;
    }
    return ids;
  }

  /** One poll of the upstream favorites. The very first check seeds the baseline instead of flagging everything as new. */
  async check() {
    if (this.checking) return this.status();
    this.checking = true;
    const found = [];
    try {
      const data = await this.ctx.upstream.favorites('post', { fresh: true });
      const artists = await this.ctx.upstream.favorites('artist', { fresh: true });
      const keys = new Set(asList(data).map(favKey).filter(Boolean));
      const baseline = !this.data.lastCheck && !Object.keys(this.data.seen).length;
      if (baseline) {
        this.data.seen = {};
        const now = new Date().toISOString();
        for (const k of keys) this.data.seen[k] = now;
        this.data.newIds = [];
      } else {
        const fresh = [...keys].filter((k) => !this.data.seen[k] && !this.data.newIds.includes(k));
        if (fresh.length) {
          this.data.newIds = [...this.data.newIds, ...fresh].slice(-2000);
          found.push(`${plural(fresh.length, 'newly favourited post')}`);
        }
      }
      const failed = await this.checkCreators(asList(artists), found);
      this.data.lastCheck = new Date().toISOString();
      this.data.lastError = failed;
    } catch (e) {
      this.data.lastError = String(e.message || e);
    } finally { this.checking = false; }
    this.save();
    if (this.data.enabled) this.schedule();
    this.broadcast();
    if (found.length) await this.notify('Pawchive: new favorites activity', found.join('\n'));
    return this.status();
  }

  /**
   * A creator is flagged when its update time moves past the recorded one. First sighting only records it.
   * The time is only advanced once that creator's posts were read, so a failed request is retried next check.
   */
  async checkCreators(list, found) {
    const present = new Set();
    let budget = INDEX_PER_CHECK, failed = null;
    this.pending = 0;
    // opted-in creators are indexed first
    const rows = list.filter(creatorKey).sort((a, b) => !!this.data.auto[creatorKey(b)] - !!this.data.auto[creatorKey(a)]);
    for (const x of rows) {
      const key = creatorKey(x), service = String(x.service), id = String(x.id);
      present.add(key);
      const ts = favTs(x), before = this.data.creators[key] || 0, known = this.data.known[key];
      const moved = before > 0 && ts > before;
      try {
        if (moved) {
          const listed = await this.listPosts(service, id, known);
          const fresh = known ? newPostIds(listed, known) : [];
          this.data.known[key] = [...new Set([...listed, ...(known || [])])].slice(0, KNOWN_MAX);
          if (!this.data.newCreatorIds.includes(key)) this.data.newCreatorIds.push(key);
          if (fresh.length) this.data.newPosts[key] = [...new Set([...fresh, ...(this.data.newPosts[key] || [])])].slice(0, KNOWN_MAX);
          const auto = fresh.length && this.data.auto[key];
          if (auto) this.ctx.jobs.create({ service, creator: id, creatorName: x.name ? String(x.name).slice(0, 120) : undefined, postIds: fresh, auto: true });
          found.push(`${x.name || id} (${service}): ${fresh.length ? plural(fresh.length, 'new post') : 'updated'}${auto ? ', downloading' : ''}`);
        } else if (!known) {
          if (budget > 0) { budget--; this.data.known[key] = await this.listPosts(service, id); } else this.pending++;
        }
        if (ts > before) this.data.creators[key] = ts;
      } catch (e) {
        if (e.status === 401 || e.status === 429) throw e;
        failed = `${x.name || id}: ${e.message || e}`;
      }
    }
    if (present.size) {                                            // forget creators that are no longer favourites
      this.data.newCreatorIds = this.data.newCreatorIds.filter((k) => present.has(k));
      for (const map of [this.data.creators, this.data.known, this.data.newPosts, this.data.auto]) {
        for (const k of Object.keys(map)) if (!present.has(k)) delete map[k];
      }
    }
    return failed;
  }

  /** Mark new favorites as seen: given keys, or all of them. */
  dismiss({ ids, all } = {}) {
    const drop = all ? [...this.data.newIds] : (Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : []);
    // creator keys are service/id, post keys service/user/id, so the two never collide
    this.data.newCreatorIds = all ? [] : this.data.newCreatorIds.filter((k) => !drop.includes(k));
    if (all) this.data.newPosts = {}; else for (const k of drop) delete this.data.newPosts[k];
    const now = new Date().toISOString();
    for (const k of drop) if (this.data.newIds.includes(k)) this.data.seen[k] ??= now;
    this.data.newIds = this.data.newIds.filter((k) => !drop.includes(k));
    const seen = Object.keys(this.data.seen);
    if (seen.length > 5000) for (const k of seen.slice(0, seen.length - 5000)) delete this.data.seen[k];
    this.save();
    return this.status();
  }

  /** POST to NOTIFY_URL in the shape ntfy, Discord, Slack or a generic JSON webhook expects. */
  async notify(title, message) {
    const { notifyUrl: url, notifyFormat } = this.ctx.cfg;
    if (!url) return;
    try {
      const host = new URL(url).hostname;
      const format = notifyFormat || (/(^|\.)discord(app)?\.com$/.test(host) ? 'discord' : host === 'hooks.slack.com' ? 'slack' : host.includes('ntfy') ? 'ntfy' : 'json');
      const text = `${title}\n${message}`.slice(0, 1900);
      const body = format === 'ntfy' ? message.slice(0, 3500) : JSON.stringify(format === 'discord' ? { content: text, allowed_mentions: { parse: [] } } : format === 'slack' ? { text } : { title, message });
      const headers = format === 'ntfy' ? { Title: title.replace(/[^\x20-\x7e]/g, '?') } : { 'Content-Type': 'application/json' };
      const r = await this.ctx.fetch(url, { method: 'POST', headers: { 'User-Agent': UA, ...headers }, body, signal: AbortSignal.timeout(10000) });
      await r.body?.cancel().catch(() => {});
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      this.data.notifyError = null;
    } catch (e) {
      this.data.notifyError = `notification failed: ${e.cause?.code || e.message}`;
    }
    this.broadcast();
  }
  async testNotify() {
    if (!this.ctx.cfg.notifyUrl) throw new HttpError(400, 'NOTIFY_URL is not set');
    await this.notify('pawchive-web test', 'Notifications are working.');
    if (this.data.notifyError) throw new HttpError(502, this.data.notifyError);
    return { ok: true };
  }

  /** Push the current status to every SSE listener (same connections the job events use). */
  broadcast() {
    try {
      const msg = `event: favorites\ndata: ${JSON.stringify(this.status())}\n\n`;
      for (const c of this.ctx.jobs.clients) c.write(msg);
    } catch { /* the job manager owns those connections */ }
  }
  stop() { clearTimeout(this.timer); }
}

// ===========================================================================
// HTTP helpers
// ===========================================================================
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin', 'X-Robots-Tag': 'noindex',
};
const FILE_HEADERS = { 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer' };

function json(res, status, body, extra = {}) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...extra });
  res.end(buf);
}

async function readJson(req, limit = 65536) {
  const ct = req.headers['content-type'] || '';
  if (!ct.includes('application/json')) throw new HttpError(415, 'Content-Type must be application/json');
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw new HttpError(413, 'request too large'); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'invalid JSON'); }
}

const ID_OK = /^(?!\.{1,2}$)[\w.@-]{1,120}$/;   // '.' and '..' would be collapsed by URL normalisation upstream
const SVC_OK = /^[a-z0-9_-]{1,40}$/i;
function ident(v, re = ID_OK, what = 'id') { if (!re.test(v ?? '')) throw new HttpError(400, `invalid ${what}`); return v; }

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') { const n = Number(m[2]); start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  return start <= end && start < size ? { start, end } : 'bad';
}

function resolveInside(root, rel) {
  const segs = String(rel || '').split('/').filter(Boolean);
  if (segs.some((s) => s === '.' || s === '..' || s.includes('\0') || s.includes('\\'))) return null;
  const full = path.join(root, ...segs);
  return full === root || full.startsWith(root + path.sep) ? { full, rel: segs.join('/') } : null;
}
async function safeReal(root, full) {
  try {
    const [r, f] = await Promise.all([fsp.realpath(root), fsp.realpath(full)]);
    return f === r || f.startsWith(r + path.sep) ? f : null;
  } catch { return null; }
}

async function serveLocalFile(req, res, full, { download = false, name } = {}) {
  const st = await fsp.stat(full);
  if (!st.isFile()) throw new HttpError(404, 'not a file');
  const type = typeByName(full);
  const inline = !download && INLINE_SAFE.test(type);
  const headers = { ...FILE_HEADERS, 'Content-Type': inline ? type : (/^(text\/plain|application\/json)/.test(type) ? type : 'application/octet-stream'),
    'Accept-Ranges': 'bytes', 'Last-Modified': st.mtime.toUTCString(), 'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', name || path.basename(full)),
    'Cache-Control': 'private, max-age=60' };
  const range = parseRange(req.headers.range, st.size);
  if (range === 'bad') { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
  if (range) {
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${st.size}`, 'Content-Length': range.end - range.start + 1 });
    if (req.method === 'HEAD') return res.end();
    return pipeline(fs.createReadStream(full, { start: range.start, end: range.end }), res).catch(() => {});
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  return pipeline(fs.createReadStream(full), res).catch(() => {});
}

async function* walk(dir, rel = '') {
  const items = (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const it of items) {
    if (it.name.endsWith('.part') || it.isSymbolicLink()) continue;
    const full = path.join(dir, it.name), r = rel ? `${rel}/${it.name}` : it.name;
    if (it.isDirectory()) yield* walk(full, r);
    else if (it.isFile()) yield { full, rel: r };
  }
}

const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

// ===========================================================================
// App
// ===========================================================================
export function createApp(cfg, { fetchImpl = globalThis.fetch, verify = true } = {}) {
  fs.mkdirSync(cfg.libraryDir, { recursive: true });
  fs.mkdirSync(cfg.cacheDir, { recursive: true });
  const ctx = { cfg, fetch: fetchImpl, verify };
  ctx.upstream = new Upstream(cfg, fetchImpl);
  ctx.state = new State(path.join(cfg.dataDir, 'state.json'));
  ctx.creators = new CreatorIndex(ctx);
  ctx.jobs = new JobManager(ctx);
  ctx.favwatch = new FavoritesWatch(ctx);
  ctx.jobs.pump();                                             // restart anything that was queued at shutdown
  const log = (...a) => { if (cfg.log) console.error(new Date().toISOString(), ...a); };
  const cfgSiteHost = (() => { try { return new URL(cfg.site).host; } catch { return ''; } })();
  const cfgFilesHost = (() => { try { return new URL(cfg.filesBase).host; } catch { return ''; } })();
  const authHash = (s) => crypto.createHash('sha256').update(s).digest();

  function checkAuth(req) {
    if (!cfg.authUser) return true;
    const m = /^Basic (.+)$/i.exec(req.headers.authorization || '');
    if (!m) return false;
    const [u, ...rest] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
    return crypto.timingSafeEqual(authHash(u), authHash(cfg.authUser)) && crypto.timingSafeEqual(authHash(rest.join(':')), authHash(cfg.authPass));
  }
  /**
   * Without a password, a hostile web page can point its own domain at this machine (DNS rebinding) and be
   * "same origin". Only names that a public site cannot own are accepted, plus ALLOWED_HOSTS.
   */
  function checkHost(req) {
    if (cfg.authUser) return true;
    let h;
    try { h = new URL(`http://${req.headers.host}`).hostname.toLowerCase().replace(/\.$/, ''); } catch { return false; }
    return h.startsWith('[') || net.isIP(h) > 0 || !h.includes('.') || /\.(localhost|local|lan|home\.arpa|internal)$/.test(h) || cfg.allowedHosts.includes(h);
  }
  function checkOrigin(req) {
    const o = req.headers.origin;
    if (!o) return true;
    try { return new URL(o).host === req.headers.host; } catch { return false; }
  }

  const sessionStatus = () => ({ set: !!cfg.session, source: cfg.sessionSource, masked: cfg.session ? `${cfg.session.slice(0, 4)}…${cfg.session.slice(-4)} (${cfg.session.length} chars)` : '' });

  async function setSessionCookie(req) {
    const b = await readJson(req);
    if (typeof b.session !== 'string') throw new HttpError(400, 'body must be { session: "cookie value" }');
    // Accept "abc123", "session=abc123", or a whole Cookie header: use the session= pair.
    const first = String(b.session).split(';').map((x) => x.trim()).find(Boolean) || '';
    const s = first.replace(/^session=/i, '').replace(/^["']|["']$/g, '').trim();
    if (s.length > 8192) throw new HttpError(400, 'session cookie too long');
    if (s) {
      await fsp.mkdir(cfg.dataDir, { recursive: true });
      await fsp.writeFile(cfg.sessionFile, s + '\n', { mode: 0o600 });
      ctx.upstream.setSession(s); cfg.sessionSource = 'saved';
    } else {
      await fsp.rm(cfg.sessionFile, { force: true });
      ctx.upstream.setSession(''); cfg.sessionSource = '';
    }
    log('session cookie', s ? `updated (${s.length} chars)` : 'cleared');
    return sessionStatus();
  }

  // ---- handlers ----------------------------------------------------------
  async function creatorBundle(service, id) {
    const keys = ['profile', 'links', 'tags', 'announcements', ...(service === 'fanbox' ? ['fancards'] : [])];
    const results = await Promise.allSettled(keys.map((k) => ctx.upstream.info(k, service, id)));
    const out = { service, id, errors: {} };
    results.forEach((r, i) => { if (r.status === 'fulfilled') out[keys[i]] = r.value; else out.errors[keys[i]] = r.reason?.message || 'failed'; });
    if (!out.profile && results.every((r) => r.status === 'rejected')) throw results[0].reason;
    return out;
  }

  async function postsPage(service, id, url) {
    const o = Math.max(0, Number.parseInt(url.searchParams.get('o') || '0', 10) || 0);
    const list = await ctx.upstream.posts(service, id, { o, q: url.searchParams.get('q') || undefined, tag: url.searchParams.get('tag') || undefined });
    const posts = list.map((p) => { const n = normalizePost(p, service, id, { withContent: false }); n.fileCount = (p.file || p.attachments) ? n.fileCount : null; return n; });
    return { offset: o, nextOffset: o + list.length, hasMore: list.length > 0 && list.length >= ctx.upstream.pageMax, count: list.length, posts };
  }

  async function proxyFile(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    let segs;
    try { segs = fileSegments(decodeURIComponent(url.pathname.slice(3))); } catch { segs = null; }
    if (!segs) throw new HttpError(400, 'invalid file path');
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const fwd = {};
    for (const h of ['range', 'if-range', 'if-none-match', 'if-modified-since']) if (req.headers[h]) fwd[h] = req.headers[h];
    let r = null;
    if (url.pathname.startsWith('/t/')) {
      r = await fetchUrlUpstream(ctx, `${cfg.thumbsBase}/thumbnail/data/${segs.map(encodeURIComponent).join('/')}`, { headers: fwd, signal: ac.signal }).catch(() => null);
      if (r && ![200, 206, 304].includes(r.status)) { await r.body?.cancel().catch(() => {}); log('thumbnail', r.status, segs.join('/')); r = null; }
    }
    r ??= await fetchFileUpstream(ctx, segs, { headers: fwd, signal: ac.signal });      // no preview: use the original
    if (r.status === 404) { await r.body?.cancel().catch(() => {}); throw new HttpError(404, 'file not found on the file host'); }
    if (![200, 206, 304, 416].includes(r.status)) { await r.body?.cancel().catch(() => {}); throw new HttpError(502, `file host HTTP ${r.status}`); }
    const name = url.searchParams.get('name') || segs.at(-1);
    let type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type || type === 'application/octet-stream' || type === 'binary/octet-stream') type = typeByName(name);
    const wantDl = url.searchParams.get('dl') === '1';
    const inline = !wantDl && INLINE_SAFE.test(type);
    const stem = segs.at(-1).replace(/\.[^.]*$/, '').toLowerCase();
    const h = { ...FILE_HEADERS, 'Content-Type': inline ? type : 'application/octet-stream', 'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', name),
      'Cache-Control': SHA.test(stem) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600', 'Accept-Ranges': 'bytes' };
    for (const k of ['content-length', 'content-range', 'etag', 'last-modified']) { const v = r.headers.get(k); if (v) h[k] = v; }
    res.writeHead(r.status, h);
    if (req.method === 'HEAD' || r.status === 304 || r.status === 416 || !r.body) { await r.body?.cancel().catch(() => {}); return res.end(); }
    await pipeline(Readable.fromWeb(r.body), res).catch(() => {});
  }

  async function zipPosts(req, res, url) {
    const targets = url.searchParams.getAll('post').map((s) => {
      const [service, creator, post] = s.split('/');
      return { service: ident(service, SVC_OK, 'service'), creator: ident(creator), post: ident(post) };
    });
    if (!targets.length) throw new HttpError(400, 'no posts given');
    if (targets.length > cfg.maxZipPosts) throw new HttpError(400, `at most ${cfg.maxZipPosts} posts per ZIP`);
    const only = targets.length === 1 && url.searchParams.get('files') ? new Set(url.searchParams.get('files').split(',').map(Number).filter(Number.isInteger)) : null;
    const meta = url.searchParams.get('meta') === '1';
    const posts = [];
    for (const t of targets) posts.push(normalizePost(await ctx.upstream.post(t.service, t.creator, t.post), t.service, t.creator));
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const skipped = [];
    const dateOf = (p) => { const d = p.published ? new Date(p.published) : null; return d && !Number.isNaN(+d) ? d : null; };
    async function* entries() {
      for (const p of posts) {
        const d = dateOf(p);
        const folder = posts.length > 1 ? `${clean(`${d ? d.toISOString().slice(0, 10) : '0000-00-00'}_${p.id}_${p.title || 'untitled'}`, 120)}/` : '';
        if (meta) {
          yield bufferEntry(`${folder}post.json`, JSON.stringify({ ...p, files: undefined }, null, 2), d ?? undefined);
          if (p.content?.trim()) yield bufferEntry(`${folder}content.html`, p.content, d ?? undefined);
        }
        let i = 0;
        for (const f of p.files) {
          i++;
          if (only && !only.has(f.index)) continue;
          yield {
            name: folder + cleanFilename(`${String(i).padStart(3, '0')}_${f.name}`), mtime: d ?? undefined,
            open: async () => {
              const r = f.remote
                ? await fetchUrlUpstream(ctx, f.remote, { signal: ac.signal })
                : await fetchFileUpstream(ctx, fileSegments(f.path), { signal: ac.signal });
              if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new Error(`HTTP ${r.status}`); }
              const len = r.headers.get('content-length');
              return { size: len && /^\d+$/.test(len) ? Number(len) : null, body: r.body };
            },
          };
        }
      }
      if (skipped.length) yield bufferEntry('_MISSING.txt', `These files could not be fetched:\n${skipped.map((s) => `- ${s}`).join('\n')}\n`);
    }
    const first = posts[0], d0 = dateOf(first);
    const fname = posts.length > 1 ? `${clean(first.creator)}_${posts.length}_posts.zip` : `${clean(first.creator)}_${d0 ? d0.toISOString().slice(0, 10) : 'post'}_${first.id}_${clean(first.title, 60)}.zip`;
    res.writeHead(200, { ...FILE_HEADERS, 'Content-Type': 'application/zip', 'Content-Disposition': contentDisposition('attachment', fname), 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    await pipeline(Readable.from(zipStream(entries(), { onSkip: (e, err) => skipped.push(`${e.name} (${err.message})`) })), res).catch((e) => log('zip aborted:', e.message));
  }

  async function libraryZip(req, res, url) {
    const target = resolveInside(cfg.libraryDir, url.searchParams.get('path'));
    const real = target && await safeReal(cfg.libraryDir, target.full);
    if (!real || !(await fsp.stat(real)).isDirectory()) throw new HttpError(404, 'folder not found');
    const top = path.basename(real) === path.basename(cfg.libraryDir) ? 'library' : path.basename(real);
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    async function* entries() {
      for await (const f of walk(real)) {
        const st = await fsp.stat(f.full);
        yield { name: `${top}/${f.rel}`, mtime: st.mtime, open: async () => ({ size: st.size, body: fs.createReadStream(f.full) }) };
      }
    }
    res.writeHead(200, { ...FILE_HEADERS, 'Content-Type': 'application/zip', 'Content-Disposition': contentDisposition('attachment', `${top}.zip`), 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    await pipeline(Readable.from(zipStream(entries())), res).catch((e) => log('library zip aborted:', e.message));
  }

  async function libraryDir(url) {
    const target = resolveInside(cfg.libraryDir, url.searchParams.get('path'));
    const real = target && await safeReal(cfg.libraryDir, target.full);
    if (!real) throw new HttpError(404, 'not found');
    const items = [];
    for (const it of await fsp.readdir(real, { withFileTypes: true })) {
      if (it.name.endsWith('.part') || it.isSymbolicLink()) continue;
      const st = await fsp.stat(path.join(real, it.name));
      items.push({ name: it.name, type: it.isDirectory() ? 'dir' : 'file', size: it.isDirectory() ? null : st.size, mtime: st.mtimeMs,
        media: it.isDirectory() ? null : mediaKind(it.name),
        children: it.isDirectory() ? (await fsp.readdir(path.join(real, it.name))).filter((n) => !n.endsWith('.part')).length : null });
    }
    items.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1));
    return { path: target.rel, items };
  }

  async function libraryDelete(b) {
    const t = typeof b.path === 'string' ? resolveInside(cfg.libraryDir, b.path) : null;
    if (!t || !t.rel) throw new HttpError(400, 'give the path of a file or folder inside the library');
    const st = await fsp.lstat(t.full).catch(() => null);
    if (!st || !(await safeReal(cfg.libraryDir, path.dirname(t.full)))) throw new HttpError(404, 'not found');
    const inside = (a, z) => a === z || a.startsWith(z + '/');
    if (ctx.jobs.jobs.some((j) => j.status === 'running' && (!j.dir || inside(j.dir, t.rel) || inside(t.rel, j.dir)))) {
      throw new HttpError(409, 'a download is writing there - cancel it or wait for it to finish');
    }
    await fsp.rm(t.full, { recursive: true, force: true });      // a symlink is removed itself, never followed
    log('library delete', t.rel);
    return { ok: true, path: t.rel };
  }

  /** Proxy a full (signed) upstream URL — *.pawchive.pw only, so it can never become an open relay. */
  async function proxyRemote(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    let u;
    try { u = new URL(url.searchParams.get('u') || ''); } catch { u = null; }
    // pawchive.pw and any host the operator configured as site/filesBase (covers self-hosted deployments
    // and the tests); https for the pawchive domains, plain http only for the configured hosts
    const allowed = (() => {
      if (!u) return false;
      const paw = u.hostname === 'pawchive.pw' || u.hostname.endsWith('.pawchive.pw');
      const local = u.host === cfgSiteHost || u.host === cfgFilesHost;
      return u.protocol === 'https:' ? (paw || local) : local;
    })();
    if (!allowed) throw new HttpError(400, 'only pawchive.pw file URLs can be proxied');
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const fwd = {};
    for (const h of ['range', 'if-range', 'if-none-match', 'if-modified-since']) if (req.headers[h]) fwd[h] = req.headers[h];
    const r = await fetchUrlUpstream(ctx, u.href, { headers: fwd, signal: ac.signal });
    if (r.status === 404) { await r.body?.cancel().catch(() => {}); throw new HttpError(404, 'not found upstream'); }
    if (![200, 206, 304, 416].includes(r.status)) { await r.body?.cancel().catch(() => {}); throw new HttpError(502, `upstream HTTP ${r.status}`); }
    const name = url.searchParams.get('name') || u.pathname.split('/').pop() || 'file';
    let type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type || type === 'application/octet-stream' || type === 'binary/octet-stream' || type.includes('html')) type = typeByName(name);
    const wantDl = url.searchParams.get('dl') === '1';
    const inline = !wantDl && INLINE_SAFE.test(type);
    const h = { ...FILE_HEADERS, 'Content-Type': inline ? type : 'application/octet-stream', 'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', name),
      'Cache-Control': 'no-store', 'Accept-Ranges': 'none' };
    for (const k of ['content-length', 'content-range', 'etag', 'last-modified']) { const v = r.headers.get(k); if (v) h[k] = v; }
    res.writeHead(r.status, h);
    if (req.method === 'HEAD' || r.status === 304 || r.status === 416 || !r.body) { await r.body?.cancel().catch(() => {}); return res.end(); }
    await pipeline(Readable.fromWeb(r.body), res).catch(() => {});
  }

  /** Creator avatar ('icon') / banner images, served by the main site. 204 = this creator has none. */
  async function proxyCreatorImage(req, res, kind, service, id) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    const u = `${cfg.site}/${kind === 'icon' ? 'icons' : 'banners'}/${encodeURIComponent(ident(service, SVC_OK, 'service'))}/${encodeURIComponent(ident(id))}`;
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const r = await fetchUrlUpstream(ctx, u, { headers: req.headers['if-none-match'] ? { 'If-None-Match': req.headers['if-none-match'] } : {}, signal: ac.signal, retries: 1 });
    if (r.status === 204 || r.status === 404) { await r.body?.cancel().catch(() => {}); throw new HttpError(404, `no ${kind} image for this creator`); }
    if (r.status !== 200 && r.status !== 304) { await r.body?.cancel().catch(() => {}); throw new HttpError(502, `upstream HTTP ${r.status}`); }
    const type = (r.headers.get('content-type') || 'image/webp').split(';')[0].trim().toLowerCase();
    const h = { ...FILE_HEADERS, 'Content-Type': INLINE_SAFE.test(type) || type === 'image/webp' ? type : 'image/webp', 'Cache-Control': 'public, max-age=86400' };
    for (const k of ['content-length', 'etag']) { const v = r.headers.get(k); if (v) h[k] = v; }
    res.writeHead(r.status, h);
    if (req.method === 'HEAD' || r.status === 304 || !r.body) { await r.body?.cancel().catch(() => {}); return res.end(); }
    await pipeline(Readable.fromWeb(r.body), res).catch(() => {});
  }

  async function serveStatic(req, res, pathname) {
    let rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const t = resolveInside(cfg.publicDir, rel);
    if (!t) throw new HttpError(404, 'not found');
    let st;
    try { st = await fsp.stat(t.full); } catch { throw new HttpError(404, 'not found'); }
    if (!st.isFile()) throw new HttpError(404, 'not found');
    const buf = await fsp.readFile(t.full);
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': STATIC_TYPES[path.extname(t.full)] || 'application/octet-stream', 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : buf);
  }

  async function route(req, res) {
    let url;
    try { url = new URL(req.url, 'http://local'); } catch { throw new HttpError(400, 'bad URL'); }
    const p = url.pathname, m = req.method;
    const isRead = m === 'GET' || m === 'HEAD';

    if (p === '/api/health') return json(res, 200, { ok: true, version: VERSION });
    if (!checkHost(req)) throw new HttpError(403, 'unrecognised host name - add it to ALLOWED_HOSTS (or set AUTH_USER/AUTH_PASS)');
    if (!checkAuth(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="pawchive-web", charset="UTF-8"', 'Content-Type': 'text/plain' }); return res.end('Authentication required'); }
    if (!isRead && !checkOrigin(req)) throw new HttpError(403, 'cross-origin request refused');

    if (p.startsWith('/f/') || p.startsWith('/t/')) return proxyFile(req, res, url);
    if (p.startsWith('/fr/')) return proxyRemote(req, res, url);
    if (p.startsWith('/lib/')) {
      let rel;
      try { rel = decodeURIComponent(p.slice(5)); } catch { throw new HttpError(400, 'bad path encoding'); }
      const t = resolveInside(cfg.libraryDir, rel);
      const real = t && await safeReal(cfg.libraryDir, t.full);
      if (!real) throw new HttpError(404, 'not found');
      return serveLocalFile(req, res, real, { download: url.searchParams.get('dl') === '1', name: path.basename(real) });
    }

    let mm;
    if (p.startsWith('/api/')) {
      if (isRead) {
        if (p === '/api/config') return json(res, 200, { version: VERSION, node: process.version, site: cfg.site, filesBase: cfg.filesBase, hasSession: !!cfg.session, sessionSource: cfg.sessionSource, sessionMasked: cfg.session ? `${cfg.session.slice(0, 4)}…${cfg.session.slice(-4)}` : '', auth: !!cfg.authUser, workers: cfg.workers, maxZipPosts: cfg.maxZipPosts });
        if (p === '/api/session') return json(res, 200, sessionStatus());
        if (p === '/api/services') { await ctx.creators.ensure(); return json(res, 200, { services: ctx.creators.services, total: ctx.creators.rows.length, loadedAt: ctx.creators.loadedAt, stale: ctx.creators.stale }); }
        if (p === '/api/creators') {
          await ctx.creators.ensure(url.searchParams.get('refresh') === '1');
          const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '48', 10) || 48));
          const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0);
          const service = url.searchParams.get('service') || '';
          if (service) ident(service, SVC_OK, 'service');
          return json(res, 200, { ...ctx.creators.query({ q: url.searchParams.get('q') || '', service, limit, offset }), offset, limit, loadedAt: ctx.creators.loadedAt, stale: ctx.creators.stale });
        }
        if ((mm = /^\/api\/(icon|banner)\/([^/]+)\/([^/]+)$/.exec(p))) return proxyCreatorImage(req, res, mm[1], mm[2], mm[3]);
        if (p === '/api/favorites') {
          const type = url.searchParams.get('type');
          if (type && !['post', 'artist'].includes(type)) throw new HttpError(400, 'type must be "post" or "artist"');
          const fresh = url.searchParams.get('fresh') === '1';
          const data = await ctx.upstream.favorites(type || undefined, { fresh });
          const items = asList(data).filter((x) => x && typeof x === 'object' && x.id != null);
          // most recently updated first; ties fall back to the favourite sequence
          items.sort((a, b) => favTs(b) - favTs(a) || (Number(b.faved_seq) || 0) - (Number(a.faved_seq) || 0));
          for (const x of items) {
            if (type === 'post' ? ctx.favwatch.isNew(favKey(x)) : ctx.favwatch.isNewCreator(creatorKey(x))) x.isNew = true;
          }
          return json(res, 200, { type: type || 'artist', items });
        }
        if (p === '/api/favorites/watch') return json(res, 200, ctx.favwatch.status());
        if ((mm = /^\/api\/creator\/([^/]+)\/([^/]+)$/.exec(p))) return json(res, 200, await creatorBundle(ident(mm[1], SVC_OK, 'service'), ident(mm[2])));
        if ((mm = /^\/api\/creator\/([^/]+)\/([^/]+)\/posts$/.exec(p))) return json(res, 200, await postsPage(ident(mm[1], SVC_OK, 'service'), ident(mm[2]), url));
        if ((mm = /^\/api\/post\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(p))) {
          const [s, c, id] = [ident(mm[1], SVC_OK, 'service'), ident(mm[2]), ident(mm[3])];
          return json(res, 200, normalizePost(await ctx.upstream.post(s, c, id), s, c));
        }
        if ((mm = /^\/api\/post\/([^/]+)\/([^/]+)\/([^/]+)\/(comments|revisions)$/.exec(p))) {
          const [s, c, id] = [ident(mm[1], SVC_OK, 'service'), ident(mm[2]), ident(mm[3])];
          return json(res, 200, await ctx.upstream[mm[4]](s, c, id));
        }
        if ((mm = /^\/api\/hash\/([0-9a-fA-F]{64})$/.exec(p))) return json(res, 200, await ctx.upstream.hash(mm[1].toLowerCase()));
        if (p === '/api/zip') return zipPosts(req, res, url);
        if (p === '/api/endpoints') return json(res, 200, await ctx.upstream.checkSpec(false));
        if (p === '/api/state/done') { const s = ident(url.searchParams.get('service'), SVC_OK, 'service'), c = ident(url.searchParams.get('creator')); const dirs = () => { const base = path.join(cfg.libraryDir, clean(s)); try { return fs.readdirSync(base).filter((n) => n.endsWith(`[${c}]`)).map((n) => path.join(base, n)); } catch { return []; } };
          return json(res, 200, { done: ctx.state.savedFor(`${s}/${c}/`, cfg.libraryDir, dirs) }); }
        if (p === '/api/jobs') return json(res, 200, { jobs: ctx.jobs.snapshot() });
        if (p === '/api/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          res.write(`retry: 3000\nevent: jobs\ndata: ${JSON.stringify(ctx.jobs.snapshot())}\n\n`);
          res.write(`event: favorites\ndata: ${JSON.stringify(ctx.favwatch.status())}\n\n`);
          ctx.jobs.clients.add(res);
          res.on('close', () => ctx.jobs.clients.delete(res));
          return;
        }
        if (p === '/api/library/dir') return json(res, 200, await libraryDir(url));
        if (p === '/api/library/zip') return libraryZip(req, res, url);
      } else if (m === 'POST') {
        if (p === '/api/endpoints/refresh') return json(res, 200, await ctx.upstream.checkSpec(true));
        if (p === '/api/session') return json(res, 200, await setSessionCookie(req));
        if (p === '/api/favorites/watch') { const b = await readJson(req); return json(res, 200, ctx.favwatch.configure(b)); }
        if (p === '/api/favorites/check') return json(res, 200, await ctx.favwatch.check());
        if (p === '/api/favorites/dismiss') { const b = await readJson(req); return json(res, 200, ctx.favwatch.dismiss(b)); }
        if (p === '/api/favorites/auto') {
          const b = await readJson(req);
          return json(res, 200, await ctx.favwatch.setAuto(ident(b.service, SVC_OK, 'service'), ident(String(b.id ?? '')), !!b.enabled));
        }
        if (p === '/api/notify/test') { await readJson(req); return json(res, 200, await ctx.favwatch.testNotify()); }
        if (p === '/api/library/delete') return json(res, 200, await libraryDelete(await readJson(req)));
        if ((mm = /^\/api\/jobs\/([\w-]+)\/retry$/.exec(p))) return json(res, 202, ctx.jobs.retry(mm[1]).toJSON());
        if (p === '/api/jobs') {
          const b = await readJson(req);
          const spec = { service: ident(b.service, SVC_OK, 'service'), creator: ident(String(b.creator ?? '')), creatorName: typeof b.creatorName === 'string' ? b.creatorName.slice(0, 120) : undefined,
            postIds: Array.isArray(b.postIds) ? b.postIds.slice(0, 5000).map((x) => ident(String(x))) : undefined,
            since: /^\d{4}-\d{2}-\d{2}$/.test(b.since || '') ? b.since : undefined, until: /^\d{4}-\d{2}-\d{2}$/.test(b.until || '') ? b.until : undefined,
            maxPosts: Number.isInteger(b.maxPosts) && b.maxPosts > 0 ? b.maxPosts : undefined, ext: Array.isArray(b.ext) ? b.ext.map(String).slice(0, 30) : undefined,
            query: typeof b.query === 'string' && b.query ? b.query.slice(0, 200) : undefined, includeMeta: !!b.includeMeta, force: !!b.force,
            stopAfterKnown: Number.isInteger(b.stopAfterKnown) && b.stopAfterKnown > 0 ? b.stopAfterKnown : undefined };
          if (!spec.postIds?.length && !b.all) throw new HttpError(400, 'give postIds or all:true');
          return json(res, 202, ctx.jobs.create(spec).toJSON());
        }
        if ((mm = /^\/api\/jobs\/([\w-]+)\/cancel$/.exec(p))) { const j = ctx.jobs.cancel(mm[1]); if (!j) throw new HttpError(404, 'no such job'); return json(res, 200, j.toJSON()); }
        if (p === '/api/jobs/clear') { ctx.jobs.clear(); return json(res, 200, { ok: true }); }
      }
      throw new HttpError(404, 'unknown API route');
    }
    if (!isRead) throw new HttpError(405, 'method not allowed');
    return serveStatic(req, res, p);
  }

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    try { await route(req, res); }
    catch (e) {
      const status = clientStatus(e);
      if (status >= 500) log('error:', req.method, req.url.split('?')[0], e.stack || e.message);
      if (!res.headersSent) json(res, status, { error: e.message || 'error' }); else res.destroy();
    } finally {
      if (cfg.log && !req.url.startsWith('/api/events') && !req.url.startsWith('/api/health')) res.on('close', () => log(req.method, req.url.split('?')[0].slice(0, 120), res.statusCode, `${Date.now() - t0}ms`));
    }
  });
  server.keepAliveTimeout = 30000;

  return {
    server, ctx,
    listen: () => new Promise((resolve) => server.listen(cfg.port, cfg.host, () => resolve(server.address()))),
    close: async () => {
      ctx.favwatch.stop();
      ctx.jobs.shutdown();
      for (const c of ctx.jobs.clients) c.end();
      ctx.state.flush();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

// ===========================================================================
// Entrypoint
// ===========================================================================
async function main() {
  const cfg = loadConfig();
  let app;
  try { app = createApp(cfg); } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EROFS') {
      console.error(`Cannot write to ${cfg.dataDir} (${e.code}). Create the folder first and make it writable by the container user:\n  mkdir -p data && chown "$(id -u):$(id -g)" data   (and keep PUID/PGID in .env matching)`);
      process.exit(1);
    }
    throw e;
  }
  const addr = await app.listen();
  console.error(`pawchive-web ${VERSION} on Node ${process.version} - http://${addr.address}:${addr.port}`);
  console.error(`  site ${cfg.site} | files ${cfg.filesBase} | data ${cfg.dataDir} | session ${cfg.session ? 'set' : 'not set'}`);
  if (!cfg.authUser) console.error('  WARNING: AUTH_USER/AUTH_PASS not set - anyone who can reach this port can use your session and write to the library.');
  const stop = async () => { await app.close(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
