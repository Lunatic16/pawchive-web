// Tests for the live-spec client fixes (pawchive.pw serves the spec embedded in the
// Swagger UI HTML page, and lists creator posts at /{service}/user/{creator_id}) and
// for the browser-entered session cookie.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, createApp, discoverPaths, extractJsonObjectAt } from '../server.js';
import { startMock } from './mock.js';

async function boot(env = {}, mockOpts = {}) {
  const mock = await startMock(mockOpts);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pwspec-'));
  const cfg = loadConfig({ PAWCHIVE_SITE: mock.base, PAWCHIVE_FILES: mock.base, DATA_DIR: dir, API_DELAY_MS: '0', LOG: '0', PORT: '0', HOST: '127.0.0.1', ...env });
  const app = createApp(cfg);
  const addr = await app.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    mock, app, base, dir, cfg,
    json: async (p, init) => { const r = await fetch(base + p, init); return { status: r.status, body: await r.json().catch(() => null), headers: r.headers }; },
    post: async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; },
    close: async () => { await app.close(); await mock.close(); await fsp.rm(dir, { recursive: true, force: true }); },
  };
}

// The real shape of https://pawchive.pw/api/swagger_schema (trimmed):
// creator posts have NO /posts suffix and placeholders are named *_id.
const REAL_SPEC = { openapi: '3.0.1', servers: [{ url: 'https://pawchive.pw/api/v1' }], paths: {
  '/creators': { get: { summary: 'List All Creators' } },
  '/posts': { get: { summary: 'List recent posts', parameters: [{ name: 'q', in: 'query' }, { name: 'o', in: 'query' }] } },
  '/{service}/user/{creator_id}/profile': { get: { summary: 'Get a creator' } },
  '/{service}/user/{creator_id}': { get: { summary: 'Get a list of creator posts', parameters: [{ name: 'q', in: 'query' }, { name: 'tag', in: 'query' }, { name: 'o', in: 'query' }] } },
  '/{service}/user/{creator_id}/post/{post_id}': { get: { summary: 'Get a specific post' } },
  '/{service}/user/{creator_id}/post/{post_id}/revisions': { get: { summary: "List a Post's Revisions" } },
  '/{service}/user/{creator_id}/post/{post_id}/comments': { get: { summary: "List a post's comments" } },
  '/{service}/user/{creator_id}/announcements': { get: { summary: 'Get creator announcements' } },
  '/{service}/user/{creator_id}/fancards': { get: { summary: 'Get fancards by creator, fanbox only' } },
  '/{service}/user/{creator_id}/links': { get: { summary: "Get a creator's linked accounts" } },
  '/{service}/user/{creator_id}/tags': { get: { summary: "Get a creator's tags" } },
  '/account/favorites': { get: { summary: 'List Account Favorites' } },
  '/search_hash/{file_hash}': { get: { summary: 'Lookup file by hash' } },
  '/app_version': { get: { summary: 'Git Commit Hash' } },
} };

test('extractJsonObjectAt: balanced braces, strings and escapes', () => {
  const doc = 'x = {"a":"} { \\" }","b":{"c":[1,2]}}; trailing';
  const o = extractJsonObjectAt(doc, doc.indexOf('{'));
  assert.deepEqual(o, { a: '} { " }', b: { c: [1, 2] } });
  assert.equal(extractJsonObjectAt('no object here', 0), null);
  assert.equal(extractJsonObjectAt('{unterminated', 0), null);
});

test('discoverPaths on the real pawchive spec: posts resolves via summary, everything maps', () => {
  const d = discoverPaths(REAL_SPEC);
  assert.equal(d.resolved.posts, '/{service}/user/{creator}');
  assert.equal(d.resolved.post, '/{service}/user/{creator}/post/{post}');
  assert.equal(d.resolved.hash, '/search_hash/{hash}');
  assert.equal(d.resolved.profile, '/{service}/user/{creator}/profile');
  assert.deepEqual(d.unresolved, {}, JSON.stringify(d.unresolved));
  // the favourite sub-endpoints stay in "unused"
  assert.ok(!d.unused.some((u) => u.includes('favorites')));
});

test('spec served as Swagger-UI HTML is parsed, posts endpoint self-heals, API check reflects it', async (t) => {
  const S = await boot({}, { htmlSpec: true, pawchiveSpec: true }); t.after(S.close);
  const eps = (await S.json('/api/endpoints')).body;
  assert.equal(eps.unresolved.posts, undefined, JSON.stringify(eps.unresolved));
  assert.equal(eps.resolved.posts, '/{service}/user/{creator}');
  assert.ok(eps.fetchedAt > 0);
  // the discovered path actually works against the mock (creator posts without /posts)
  const page = (await S.json('/api/creator/fanbox/1/posts')).body;
  assert.equal(page.posts.length, 2);
  assert.equal(page.posts[0].id, '101');
});

test('session cookie: enter in the UI, used upstream, persisted, removable', async (t) => {
  const S = await boot(); t.after(S.close);
  // not set initially
  let st = (await S.json('/api/session')).body;
  assert.equal(st.set, false); assert.equal(st.masked, '');
  // setting works, is masked, and reaches upstream as a Cookie header
  st = (await S.post('/api/session', { session: 'session=abc12345xyz789; other=1' })).body;
  assert.equal(st.set, true); assert.equal(st.source, 'saved'); assert.match(st.masked, /abc1…z789/);
  await S.json('/api/services'); // trigger an upstream call with the new cookie
  assert.equal(S.mock.state.lastCookie, 'session=abc12345xyz789');
  // persisted with the raw value (so a restart keeps it)
  const saved = fs.readFileSync(path.join(S.dir, 'session.txt'), 'utf8').trim();
  assert.equal(saved, 'abc12345xyz789');
  const cfg = (await S.json('/api/config')).body;
  assert.equal(cfg.hasSession, true); assert.equal(cfg.sessionSource, 'saved'); assert.ok(cfg.sessionMasked.includes('abc1'));
  // clearing removes the file and the header upstream
  st = (await S.post('/api/session', { session: '' })).body;
  assert.equal(st.set, false); assert.equal(st.source, '');
  assert.ok(!fs.existsSync(path.join(S.dir, 'session.txt')));
  S.mock.state.lastCookie = null;
  await S.json('/api/services'); // triggers an upstream /api/v1/creators call
  assert.equal(S.mock.state.lastCookie, null);
  // bad bodies are rejected
  assert.equal((await S.post('/api/session', { nope: 1 })).status, 400);
  assert.equal((await S.post('/api/session', { session: 42 })).status, 400);
});

test('session cookie: value saved from the UI wins over PAWCHIVE_SESSION env', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pw-sess-'));
  try {
    await fsp.writeFile(path.join(dir, 'session.txt'), 'saved-cookie-value\n');
    let cfg = loadConfig({ DATA_DIR: dir, PAWCHIVE_SESSION: 'env-cookie' });
    assert.equal(cfg.session, 'saved-cookie-value'); assert.equal(cfg.sessionSource, 'saved');
    await fsp.rm(path.join(dir, 'session.txt'));
    cfg = loadConfig({ DATA_DIR: dir, PAWCHIVE_SESSION: '"env-cookie"' });
    assert.equal(cfg.session, 'env-cookie'); assert.equal(cfg.sessionSource, 'env');
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});
