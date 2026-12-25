import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createApp, loadConfig, discoverPaths, DEFAULT_PATHS, fileSegments, fileRoute, clean, cleanFilename, contentDisposition,
  collectFiles, normalizePost, mediaKind, favTs, favKey, newPostIds } from '../server.js';
import { startMock, sha256 } from './mock.js';

const TMP = process.env.TEST_TMP || os.tmpdir();
const PY = `import zipfile,sys,json,hashlib
z=zipfile.ZipFile(sys.argv[1]); bad=z.testzip()
print(json.dumps({"bad":bad,"files":{i.filename:hashlib.sha256(z.read(i)).hexdigest() for i in z.infolist()}}))`;

async function boot(env = {}, mockOpts) {
  const mock = await startMock(mockOpts);
  const dir = await fsp.mkdtemp(path.join(TMP, 'pwtest-'));
  const cfg = loadConfig({ PAWCHIVE_SITE: mock.base, PAWCHIVE_FILES: mock.base, DATA_DIR: dir, API_DELAY_MS: '0', LOG: '0', PORT: '0', HOST: '127.0.0.1', ...env });
  const app = createApp(cfg);
  const addr = await app.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const S = {
    mock, app, base, dir, cfg,
    get: (p, init) => fetch(base + p, init),
    json: async (p, init) => { const r = await fetch(base + p, init); return { status: r.status, body: await r.json().catch(() => null), headers: r.headers }; },
    post: async (p, body, headers = {}) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; },
    async waitJob(id, ms = 20000) {
      const t0 = Date.now();
      for (;;) {
        const { body } = await S.json('/api/jobs');
        const j = body.jobs.find((x) => x.id === id);
        if (j && !['queued', 'running'].includes(j.status)) return j;
        if (Date.now() - t0 > ms) throw new Error(`job ${id} did not finish: ${JSON.stringify(j)}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    close: async () => { await app.close(); await mock.close(); await fsp.rm(dir, { recursive: true, force: true }); },
  };
  return S;
}
const pyZip = (buf) => {
  const f = path.join(TMP, `pw-${process.pid}-${Math.random().toString(36).slice(2)}.zip`);
  fs.writeFileSync(f, buf);
  const r = spawnSync('python3', ['-I', '-c', PY, f], { encoding: 'utf8' });
  fs.rmSync(f, { force: true });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const bytes = async (r) => Buffer.from(await r.arrayBuffer());

// --------------------------------------------------------------------------- pure helpers
test('helpers: path safety, naming, headers', () => {
  assert.deepEqual(fileSegments('/ab/cd/x.png'), ['ab', 'cd', 'x.png']);
  assert.deepEqual(fileSegments('/data/ab/cd/x.png'), ['ab', 'cd', 'x.png']);
  for (const bad of ['', '/', '/../x', '/a/../b', '/a/./b', '/a\\b', '/a/b\0', `/${'x'.repeat(201)}`, '/1/2/3/4/5/6/7/8/9']) assert.equal(fileSegments(bad), null, bad);
  assert.equal(fileRoute('/ab/cd/x y.png'), '/f/ab/cd/x%20y.png');
  assert.equal(fileRoute('/../etc'), null);
  assert.equal(clean('a/b:c?d'), 'a_b_c_d'); assert.equal(clean('...'), 'untitled'); assert.equal(clean('  x  '), 'x');
  const long = cleanFilename(`${'x'.repeat(300)}.png`);
  assert.ok(long.endsWith('.png') && long.length <= 150);
  const cd = contentDisposition('attachment', 'ünï "q".png');
  assert.match(cd, /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/); assert.ok(!cd.includes('\n'));
  assert.equal(mediaKind('A.JPG'), 'image'); assert.equal(mediaKind('x.mkv'), 'video'); assert.equal(mediaKind('x.zip'), 'archive'); assert.equal(mediaKind('x'), 'other');
});

test('collectFiles / normalizePost cope with both response shapes', () => {
  const h = 'a'.repeat(64);
  const raw = { id: 5, user: '9', title: ' T ', file: { name: 'cover', path: `/aa/aa/${h}.jpg` }, attachments: [{ name: 'a.zip', path: '/bb/bb/b.zip' }, { name: 'dup', path: `/aa/aa/${h}.jpg` }, null, { path: 7 }] };
  const files = collectFiles(raw);
  assert.deepEqual(files.map((f) => f.name), ['cover.jpg', 'a.zip']);
  const n = normalizePost({ post: { ...raw, attachments: [] }, attachments: raw.attachments }, 'fanbox', '9');
  assert.equal(n.title, 'T'); assert.equal(n.files.length, 2); assert.equal(n.files[0].sha, h); assert.equal(n.files[1].sha, null);
  assert.equal(n.thumb, `/t/aa/aa/${h}.jpg`);
  assert.equal(normalizePost(null, 's', 'c').files.length, 0);
  // deferred attachments (videos) carry signed remote URLs instead of a /data path
  const dv = { name: 'clip.mp4', deferred: true, temp_download_url: 'https://t2.pawchive.pw/d/x/clip.mp4?e=1&s=2', temp_url: 'https://t2.pawchive.pw/v/x/master.m3u8?e=1&s=2' };
  const dn = normalizePost({ id: 6, user: '9', title: 'V', attachments: [dv] }, 'patreon', '9');
  assert.deepEqual(collectFiles({ id: 6, attachments: [dv] }), [{ kind: 'attachment', name: 'clip.mp4', path: null, remote: 'https://t2.pawchive.pw/d/x/clip.mp4?e=1&s=2' }]);
  assert.equal(dn.files.length, 1);
  assert.equal(dn.files[0].media, 'video'); assert.equal(dn.files[0].deferred, true); assert.equal(dn.files[0].path, null); assert.equal(dn.files[0].sha, null);
  assert.equal(dn.files[0].url, `/fr/?u=${encodeURIComponent('https://t2.pawchive.pw/d/x/clip.mp4?e=1&s=2')}`);
  assert.match(dn.files[0].download, /&dl=1&name=clip\.mp4$/);
  assert.equal(dn.thumb, null, 'a video-only post has no image thumb');
});

test('discoverPaths: exact, renamed placeholders, unique-suffix match, ambiguity, prefixes', () => {
  const spec = { basePath: '/api/v1', paths: {
    '/api/v1/creators': { get: {} }, '/api/v1/{svc}/user/{uid}/profile': { get: {} }, '/api/v1/{svc}/user/{uid}/post/{pid}': { get: {}, post: {} },
    '/api/v1/lookup/search_hash/{h}': { get: {} }, '/api/v1/a/{x}/user/{y}/links': { get: {} }, '/api/v1/b/{x}/user/{y}/links': { get: {} }, '/api/v1/only-post': { post: {} } } };
  const d = discoverPaths(spec);
  assert.equal(d.resolved.creators, '/creators');
  assert.equal(d.resolved.profile, '/{service}/user/{creator}/profile');
  assert.equal(d.resolved.post, '/{service}/user/{creator}/post/{post}');
  assert.equal(d.resolved.hash, '/lookup/search_hash/{hash}');
  assert.match(d.unresolved.links, /ambiguous/); assert.match(d.unresolved.tags, /no matching/);
  assert.ok(!('recent' in d.resolved));
  assert.deepEqual(Object.keys(DEFAULT_PATHS).sort(), [...Object.keys(d.resolved), ...Object.keys(d.unresolved)].sort());
});

// --------------------------------------------------------------------------- server
test('server: basics, headers, static files, traversal', async (t) => {
  const S = await boot(); t.after(S.close);
  assert.deepEqual((await S.json('/api/health')).body.ok, true);
  const cfg = (await S.json('/api/config')).body;
  assert.equal(cfg.hasSession, false); assert.equal(cfg.auth, false); assert.ok(!JSON.stringify(cfg).includes('session='));
  const home = await S.get('/');
  assert.equal(home.status, 200); assert.match(home.headers.get('content-type'), /text\/html/);
  assert.match(home.headers.get('content-security-policy'), /script-src 'self'/); assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  for (const f of ['/app.js', '/style.css', '/favicon.svg']) assert.equal((await S.get(f)).status, 200, f);
  assert.equal((await S.get('/nope.txt')).status, 404);
  // raw (un-normalised) traversal attempts
  for (const p of ['/%2e%2e/server.js', '/..%2fserver.js', '/public/../../server.js']) {
    const status = await new Promise((res) => http.get({ host: '127.0.0.1', port: new URL(S.base).port, path: p }, (r) => { r.resume(); res(r.statusCode); }));
    assert.ok([400, 404].includes(status), `${p} -> ${status}`);
  }
  assert.equal((await S.get('/api/does-not-exist')).status, 404);
  assert.equal((await S.get('/', { method: 'DELETE' })).status, 405);
});

test('server: creators index search, facets, pagination, caching', async (t) => {
  const S = await boot(); t.after(S.close);
  const all = (await S.json('/api/creators')).body;
  assert.equal(all.total, 3); assert.equal(all.items[0].name, 'Test Artist'); assert.ok(!('_l' in all.items[0]));
  assert.deepEqual((await S.json('/api/creators?q=test')).body.items.map((c) => c.name), ['Test Artist', 'Testy McTest']);
  assert.equal((await S.json('/api/creators?q=test%20artist')).body.items[0].id, '1');
  assert.equal((await S.json('/api/creators?q=3')).body.items[0].name, 'Testy McTest');           // exact id match
  assert.equal((await S.json('/api/creators?service=patreon')).body.total, 1);
  const page = (await S.json('/api/creators?limit=1&offset=1')).body; assert.equal(page.items.length, 1); assert.equal(page.total, 3); assert.equal(page.items[0].name, 'Other Person');
  assert.equal((await S.json('/api/creators?service=bad/../x')).status, 400);
  const sv = (await S.json('/api/services')).body;
  assert.deepEqual(sv.services, [{ service: 'fanbox', count: 2 }, { service: 'patreon', count: 1 }]);
  assert.equal(S.mock.state.calls.get('/api/v1/creators'), 1, 'creator index is fetched once and cached');
  assert.ok(fs.existsSync(path.join(S.dir, 'cache', 'creators.json')));
});

test('server: creator bundle, posts paging, post detail, comments, revisions, hash', async (t) => {
  const S = await boot(); t.after(S.close);
  const b = (await S.json('/api/creator/fanbox/1')).body;
  assert.equal(b.profile.name, 'Test Artist'); assert.equal(b.links[0].title, 'Site'); assert.ok(b.fancards.length === 1);
  S.mock.state.failFancards = true;
  const b3 = await S.json('/api/creator/fanbox/3');                                              // fancards fail, the rest still renders
  assert.equal(b3.status, 200); assert.ok(b3.body.errors.fancards); assert.equal(b3.body.profile.name, 'Creator 3');
  assert.equal((await S.json('/api/creator/patreon/2')).body.fancards, undefined, 'fancards only requested for fanbox');
  assert.equal((await S.json('/api/creator/bad%20id/x')).status, 400);

  const p0 = (await S.json('/api/creator/fanbox/1/posts?o=0')).body;
  assert.deepEqual(p0.posts.map((p) => p.id), ['101', '102']); assert.equal(p0.hasMore, true); assert.equal(p0.nextOffset, 2);
  assert.equal(p0.posts[0].thumb, `/t${S.mock.assets.img1.path}`); assert.equal(p0.posts[0].fileCount, 4); assert.ok(!('content' in p0.posts[0]));
  const p1 = (await S.json('/api/creator/fanbox/1/posts?o=2')).body; assert.deepEqual(p1.posts.map((p) => p.id), ['103', '104']); assert.equal(p1.hasMore, true);
  const p2 = (await S.json('/api/creator/fanbox/1/posts?o=4')).body; assert.deepEqual(p2.posts.map((p) => p.id), ['105']); assert.equal(p2.hasMore, false);
  assert.deepEqual((await S.json('/api/creator/fanbox/1/posts?q=hello')).body.posts.map((p) => p.id), ['101']);

  const post = (await S.json('/api/post/fanbox/1/101')).body;
  assert.equal(post.title, 'Hello World'); assert.deepEqual(post.files.map((f) => f.media), ['image', 'image', 'archive', 'video']);
  assert.equal(post.files[0].sha, S.mock.assets.img1.hash); assert.match(post.files[0].download, /\?dl=1&name=cover\.png$/);
  assert.equal(post.content, '<p>First <b>post</b></p>');
  assert.equal((await S.json('/api/post/fanbox/1/999')).status, 404);
  assert.equal((await S.json('/api/post/fanbox/1/101/comments')).body[0].content, 'nice one');
  assert.equal((await S.json('/api/post/fanbox/1/101/revisions')).body[0].revision_id, 1);
  const h = S.mock.assets.img1.hash;
  assert.equal((await S.json(`/api/hash/${h.toUpperCase()}`)).body.posts[0].id, '101');
  assert.equal((await S.json('/api/hash/xyz')).status, 404);
});

test('server: file proxy (Range, HEAD, download names, hostile types, bad paths)', async (t) => {
  const S = await boot(); t.after(S.close);
  const { img1, video, evil, svg, missing } = S.mock.assets;
  const r = await S.get(`/f${img1.path}`);
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png'); assert.equal(r.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.match(r.headers.get('content-security-policy'), /sandbox/); assert.match(r.headers.get('content-disposition'), /^inline/);
  assert.equal(sha256(await bytes(r)), img1.hash);
  const rg = await S.get(`/f${video.path}`, { headers: { Range: 'bytes=10-19' } });
  assert.equal(rg.status, 206); assert.equal(rg.headers.get('content-range'), 'bytes 10-19/300000');
  assert.deepEqual(await bytes(rg), S.mock.files.get(video.path).subarray(10, 20));
  assert.equal((await S.get(`/f${video.path}`, { headers: { Range: 'bytes=999999-' } })).status, 416);
  const head = await S.get(`/f${img1.path}`, { method: 'HEAD' }); assert.equal(head.status, 200); assert.ok(Number(head.headers.get('content-length')) > 0); assert.equal((await bytes(head)).length, 0);
  const dl = await S.get(`/f${img1.path}?dl=1&name=${encodeURIComponent('My ünï file.png')}`);
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename="My _n_ file\.png"; filename\*=UTF-8''My%20%C3%BCn%C3%AF%20file\.png$/);
  for (const a of [evil, svg]) {                                                                    // never rendered inline from our origin
    const x = await S.get(`/f${a.path}`);
    assert.equal(x.headers.get('content-type'), 'application/octet-stream', a.name); assert.match(x.headers.get('content-disposition'), /^attachment/);
    assert.equal(x.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.equal((await S.get(`/f${missing.path}`)).status, 404);
  for (const bad of ['/f/..%2f..%2fetc%2fpasswd', '/f/a%2f..%2fb', '/f/%E0%A4%A', '/f/']) assert.equal((await S.get(bad)).status, 400, bad);
  assert.equal((await S.get('/f/a/../b')).status, 404, 'dot segments are normalised away by the URL parser and never reach the proxy');
  assert.equal((await S.get(`/f${img1.path}`, { method: 'POST' })).status, 405);
});

test('deferred videos via /fr/, favorites with session, creator icon/banner images', async (t) => {
  const S = await boot(); t.after(S.close);
  const A = S.mock.assets;
  // post detail exposes the deferred video through the same-origin remote proxy
  const post = (await S.json('/api/post/fanbox/1/105')).body;
  assert.deepEqual(post.files.map((f) => f.media), ['video']);
  const f = post.files[0];
  assert.equal(f.deferred, true); assert.equal(f.path, null); assert.equal(f.sha, null);
  assert.ok(f.url.startsWith('/fr/?u='), f.url);
  assert.equal(decodeURIComponent(f.url.split('u=')[1]), A.deferredVideo.temp_download_url);
  assert.match(f.download, /&dl=1&name=deferred-clip\.mp4$/);
  assert.equal((await S.json('/api/creator/fanbox/1/posts?o=4')).body.posts[0].fileCount, 1);
  // streaming through /fr/ keeps the signed params and streams the bytes
  const r = await S.get(f.url);
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'video/mp4'); assert.match(r.headers.get('content-disposition'), /^inline/);
  assert.deepEqual(await bytes(r), A.S0video);
  const dl = await S.get(`${f.url}&dl=1`);
  assert.match(dl.headers.get('content-disposition'), /^attachment/); assert.equal(dl.headers.get('cache-control'), 'no-store');
  // allow-list: only pawchive.pw (or the configured) hosts, and no open relay
  for (const bad of ['https://evil.example/x.mp4', 'http://evil.example/x.mp4', 'file:///etc/passwd', 'notaurl', ''])
    assert.equal((await S.get(`/fr/?u=${encodeURIComponent(bad)}`)).status, 400, bad);
  // download job saves the video into the library
  const j = await S.waitJob((await S.post('/api/jobs', { service: 'fanbox', creator: '1', postIds: ['105'] })).body.id);
  assert.deepEqual(j.files, { total: 1, done: 1, skipped: 0, failed: 0, missing: 0 }); assert.equal(j.status, 'done');
  const dir105 = fs.readdirSync(path.join(S.dir, 'library', 'fanbox', 'Test Artist [1]')).find((d) => d.startsWith('2024-02-01_105_'));
  assert.equal(sha256(fs.readFileSync(path.join(S.dir, 'library', 'fanbox', 'Test Artist [1]', dir105, '001_deferred-clip.mp4'))), sha256(A.S0video));
  // ZIP of a deferred post streams the temp URL too
  const zp = pyZip(await bytes(await S.get('/api/zip?post=fanbox/1/105')));
  assert.equal(zp.bad, null); assert.deepEqual(Object.keys(zp.files), ['001_deferred-clip.mp4']);
  assert.equal(zp.files['001_deferred-clip.mp4'], sha256(A.S0video));
  // favorites: 401 without a session, items with one
  const nof = await S.json('/api/favorites');
  assert.equal(nof.status, 401); assert.match(nof.body.error, /session/i);
  await S.post('/api/session', { session: 'sess-abc123' });
  const favA = (await S.json('/api/favorites')).body;
  assert.equal(favA.type, 'artist');
  assert.deepEqual(favA.items.map((x) => x.name), ['Other Person', 'Test Artist'], 'artists sorted by most recent update first');
  const favP = (await S.json('/api/favorites?type=post')).body;
  assert.equal(favP.type, 'post'); assert.equal(favP.items[0].id, '101'); assert.equal(favP.items[0].user, '1');
  assert.deepEqual(favP.items.map((x) => x.id), ['101', '105'], 'posts sorted by most recent update, not upstream order');
  assert.equal((await S.json('/api/favorites?type=bogus')).status, 400);
  // creator images: proxied from the main site; 204 upstream means "this creator has none"
  const ic = await S.get('/api/icon/fanbox/1');
  assert.equal(ic.status, 200); assert.equal(ic.headers.get('content-type'), 'image/webp');
  assert.deepEqual(await bytes(ic), A.S0icon);
  assert.ok((ic.headers.get('cache-control') || '').includes('max-age=86400'));
  assert.equal((await S.get('/api/banner/patreon/2')).status, 200);
  assert.equal((await S.get('/api/icon/fanbox/3')).status, 404, '204 upstream -> no image');
  assert.equal((await S.get('/api/banner/fanbox/nope')).status, 404);
  assert.equal((await S.get('/api/icon/bad%20service/1')).status, 400);
  assert.equal((await S.get('/api/icon/fanbox/1', { method: 'POST' })).status, 404, 'icon proxy is GET-only');
});

test('server: streaming ZIPs validate with Python (single, multi, subset, missing, limits)', async (t) => {
  const S = await boot(); t.after(S.close);
  const A = S.mock.assets;
  const one = await S.get('/api/zip?post=fanbox/1/101');
  assert.equal(one.headers.get('content-type'), 'application/zip'); assert.match(one.headers.get('content-disposition'), /^attachment; filename="1_2025-06-01_101_Hello World\.zip"/);
  let z = pyZip(await bytes(one)); assert.equal(z.bad, null);
  assert.deepEqual(z.files, { '001_cover.png': A.img1.hash, '002_b.png': A.img2.hash, '003_bundle.zip': A.zipf.hash, '004_clip.mp4': A.video.hash });
  z = pyZip(await bytes(await S.get('/api/zip?post=fanbox/1/101&meta=1')));
  assert.ok('post.json' in z.files && 'content.html' in z.files && '001_cover.png' in z.files);
  z = pyZip(await bytes(await S.get('/api/zip?post=fanbox/1/101&files=0,3')));
  assert.deepEqual(Object.keys(z.files), ['001_cover.png', '004_clip.mp4']);
  z = pyZip(await bytes(await S.get('/api/zip?post=fanbox/1/101&post=fanbox/1/102')));         // multi-post -> one folder each; 102 has a dead file
  const names = Object.keys(z.files);
  assert.ok(names.some((n) => n.startsWith('2025-06-01_101_Hello World/001_cover.png')), names.join('|'));
  assert.ok(names.some((n) => /^2025-05-01_102_.*\/001_c\.png$/.test(n)));
  assert.ok(names.includes('_MISSING.txt'));
  assert.equal((await S.get('/api/zip')).status, 400);
  for (const bad of ['fanbox/1/..', 'fanbox/../101', 'fanbox/./101', 'fanbox/1', 'fa%20nbox/1/101']) assert.equal((await S.get(`/api/zip?post=${bad}`)).status, 400, bad);
  assert.equal((await S.get('/api/zip?post=fanbox/1/999')).status, 404);
  assert.equal((await S.get('/api/zip?' + Array.from({ length: 51 }, (_, i) => `post=fanbox/1/${i}`).join('&'))).status, 400);
});

test('server: download jobs -> library, resume/skip, verification, state, cancel', async (t) => {
  const S = await boot(); t.after(S.close);
  const A = S.mock.assets;
  const j1 = await S.post('/api/jobs', { service: 'fanbox', creator: '1', postIds: ['101', '102', '103'], includeMeta: true });
  assert.equal(j1.status, 202);
  const done = await S.waitJob(j1.body.id);
  assert.equal(done.creatorName, 'Test Artist');
  assert.deepEqual(done.files, { total: 9, done: 7, skipped: 0, failed: 1, missing: 1 });
  assert.equal(done.status, 'failed'); assert.equal(done.posts.done, 1);
  assert.ok(done.errors.some((e) => /gone\.png/.test(e)) && done.errors.some((e) => /corrupt\.png.*sha256 mismatch/.test(e)), done.errors.join('|'));
  const creatorDir = path.join(S.dir, 'library', 'fanbox', 'Test Artist [1]');
  const postDir = path.join(creatorDir, '2025-06-01_101_Hello World');
  assert.equal(sha256(fs.readFileSync(path.join(postDir, '001_cover.png'))), A.img1.hash);
  assert.equal(sha256(fs.readFileSync(path.join(postDir, '004_clip.mp4'))), A.video.hash);
  assert.equal(JSON.parse(fs.readFileSync(path.join(postDir, 'post.json'), 'utf8')).title, 'Hello World');
  assert.equal(fs.readFileSync(path.join(postDir, 'content.html'), 'utf8'), '<p>First <b>post</b></p>');
  const dir102 = fs.readdirSync(creatorDir).find((d) => d.startsWith('2025-05-01_102_')); assert.ok(dir102 && !/[/"]/.test(dir102));
  const leftovers = []; for (const d of fs.readdirSync(creatorDir)) for (const f of fs.readdirSync(path.join(creatorDir, d))) if (f.endsWith('.part')) leftovers.push(f);
  assert.deepEqual(leftovers, [], 'no .part files left behind');
  assert.deepEqual((await S.json('/api/state/done?service=fanbox&creator=1')).body.done, ['101']);

  const j2 = await S.waitJob((await S.post('/api/jobs', { service: 'fanbox', creator: '1', postIds: ['101', '102'] })).body.id);
  assert.equal(j2.posts.skipped, 1, 'post 101 is already saved'); assert.equal(j2.files.skipped, 1, 'the one good file of 102 is already there'); assert.equal(j2.files.missing, 1);
  const j3 = await S.waitJob((await S.post('/api/jobs', { service: 'fanbox', creator: '1', postIds: ['101'], force: true })).body.id);
  assert.equal(j3.status, 'done'); assert.equal(j3.files.skipped, 4); assert.equal(j3.files.done, 0);

  // resume: truncate-and-.part a file, then re-run
  const video = path.join(postDir, '004_clip.mp4'); const whole = fs.readFileSync(video);
  fs.rmSync(video); fs.writeFileSync(video + '.part', whole.subarray(0, 1234));
  const j4 = await S.waitJob((await S.post('/api/jobs', { service: 'fanbox', creator: '1', postIds: ['101'], force: true })).body.id);
  assert.equal(j4.files.done, 1); assert.equal(sha256(fs.readFileSync(video)), A.video.hash); assert.ok(!fs.existsSync(video + '.part'));

  // whole-creator job with since filter + extension filter
  const j5 = await S.waitJob((await S.post('/api/jobs', { service: 'fanbox', creator: '1', all: true, since: '2025-05-15', ext: ['png'], force: true })).body.id);
  assert.equal(j5.posts.total, 1); assert.equal(j5.status, 'done');
  assert.equal((await S.post('/api/jobs', { service: 'fanbox', creator: '1' })).status, 400);

  // library browsing & serving
  const root = (await S.json('/api/library/dir?path=')).body; assert.deepEqual(root.items.map((i) => i.name), ['fanbox']);
  const lp = (await S.json(`/api/library/dir?path=${encodeURIComponent('fanbox/Test Artist [1]/2025-06-01_101_Hello World')}`)).body;
  assert.deepEqual(lp.items.map((i) => i.name), ['001_cover.png', '002_b.png', '003_bundle.zip', '004_clip.mp4', 'content.html', 'post.json']);
  assert.equal(lp.items[0].media, 'image');
  const url = `/lib/fanbox/${encodeURIComponent('Test Artist [1]')}/${encodeURIComponent('2025-06-01_101_Hello World')}`;
  const img = await S.get(`${url}/001_cover.png`); assert.equal(img.headers.get('content-type'), 'image/png'); assert.match(img.headers.get('content-disposition'), /^inline/);
  const rg = await S.get(`${url}/004_clip.mp4`, { headers: { Range: 'bytes=5-9' } }); assert.equal(rg.status, 206); assert.equal((await bytes(rg)).length, 5);
  assert.match((await S.get(`${url}/001_cover.png?dl=1`)).headers.get('content-disposition'), /^attachment/);
  const html = await S.get(`/lib/fanbox/${encodeURIComponent('Test Artist [1]')}/${encodeURIComponent(fs.readdirSync(creatorDir).find((d) => d.startsWith('2025-04-01_103_')))}/001_evil.html`);
  assert.equal(html.headers.get('content-type'), 'application/octet-stream'); assert.match(html.headers.get('content-disposition'), /^attachment/);
  const lz = pyZip(await bytes(await S.get('/api/library/zip?path=fanbox'))); assert.equal(lz.bad, null);
  assert.equal(lz.files[`fanbox/Test Artist [1]/2025-06-01_101_Hello World/001_cover.png`], A.img1.hash);
  assert.ok(Object.keys(lz.files).every((n) => !n.endsWith('.part')));

  // traversal / symlink escape
  for (const p of ['/api/library/dir?path=../..', '/api/library/dir?path=fanbox/../../..', '/api/library/zip?path=..', '/lib/..%2f..%2fetc%2fpasswd', '/lib/%2e%2e/%2e%2e/etc/passwd']) {
    const s = (await S.get(p)).status; assert.ok(s === 404 || s === 400, `${p} -> ${s}`);
  }
  fs.symlinkSync('/etc', path.join(S.dir, 'library', 'escape'));
  assert.equal((await S.get('/lib/escape/hostname')).status, 404);
  assert.equal((await S.get('/api/library/dir?path=escape')).status, 404);
  assert.ok(!(await S.json('/api/library/dir?path=')).body.items.some((i) => i.name === 'escape'));
  assert.ok(!Object.keys(pyZip(await bytes(await S.get('/api/library/zip?path='))).files).some((n) => n.includes('escape')));

  // clear finished + persisted state
  await S.post('/api/jobs/clear', {}); assert.equal((await S.json('/api/jobs')).body.jobs.length, 0);
  await S.app.close(); S.app.close = async () => {};
  assert.ok(JSON.parse(fs.readFileSync(path.join(S.dir, 'state.json'), 'utf8')).done['fanbox/1/101']);
});

test('server: a running job can be cancelled', async (t) => {
  const S = await boot({}, { latencyMs: 250 }); t.after(S.close);
  const j = (await S.post('/api/jobs', { service: 'fanbox', creator: '1', all: true })).body;
  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await S.post(`/api/jobs/${j.id}/cancel`, {})).status, 200);
  const done = await S.waitJob(j.id, 10000);
  assert.equal(done.status, 'cancelled');
  assert.equal((await S.post('/api/jobs/nope/cancel', {})).status, 404);
});

test('server: Basic auth, origin checks, JSON-only POST', async (t) => {
  const S = await boot({ AUTH_USER: 'god', AUTH_PASS: 'p:w' }); t.after(S.close);
  const ok = { Authorization: `Basic ${Buffer.from('god:p:w').toString('base64')}` };
  assert.equal((await S.get('/api/health')).status, 200);
  const no = await S.get('/'); assert.equal(no.status, 401); assert.match(no.headers.get('www-authenticate'), /^Basic/);
  assert.equal((await S.get('/api/creators')).status, 401);
  assert.equal((await S.get(`/f${S.mock.assets.img1.path}`)).status, 401);
  assert.equal((await S.get('/', { headers: { Authorization: `Basic ${Buffer.from('god:wrong').toString('base64')}` } })).status, 401);
  assert.equal((await S.get('/', { headers: ok })).status, 200);
  assert.equal((await S.json('/api/config', { headers: ok })).body.auth, true);
  const body = { service: 'fanbox', creator: '1', postIds: ['104'] };
  assert.equal((await S.post('/api/jobs', body, ok)).status, 202);
  assert.equal((await S.post('/api/jobs', body, { ...ok, Origin: 'http://evil.example' })).status, 403);
  assert.equal((await S.post('/api/jobs', body, { ...ok, Origin: S.base })).status, 202);
  const text = await fetch(`${S.base}/api/jobs`, { method: 'POST', headers: { ...ok, 'Content-Type': 'text/plain' }, body: JSON.stringify(body) }); assert.equal(text.status, 415);
  const badJson = await fetch(`${S.base}/api/jobs`, { method: 'POST', headers: { ...ok, 'Content-Type': 'application/json' }, body: '{nope' }); assert.equal(badJson.status, 400);
});

test('server: self-heals a moved endpoint from the live Swagger spec; API check endpoints', async (t) => {
  const S = await boot(); t.after(S.close);
  S.mock.state.moveHash = true;
  const h = S.mock.assets.img1.hash;
  assert.equal((await S.json(`/api/hash/${h}`)).body.id, 'moved');
  const chk = (await S.json('/api/endpoints')).body;
  assert.equal(chk.current.hash, '/lookup/search_hash/{hash}'); assert.equal(chk.resolved.hash, '/lookup/search_hash/{hash}'); assert.equal(chk.defaults.hash, '/search_hash/{hash}');
  assert.ok(fs.existsSync(path.join(S.dir, 'cache', 'spec.json')));
  assert.equal((await S.post('/api/endpoints/refresh', {})).status, 200);
  // a fresh server reuses the cached spec without needing a 404 first
  const cfg2 = loadConfig({ PAWCHIVE_SITE: S.mock.base, PAWCHIVE_FILES: S.mock.base, DATA_DIR: S.dir, API_DELAY_MS: '0', LOG: '0', PORT: '0', HOST: '127.0.0.1' });
  const app2 = createApp(cfg2); const a2 = await app2.listen();
  const before = S.mock.state.calls.get('/api/v1/search_hash/' + h) || 0;
  assert.equal((await (await fetch(`http://127.0.0.1:${a2.port}/api/hash/${h}`)).json()).id, 'moved');
  assert.equal(S.mock.state.calls.get('/api/v1/search_hash/' + h) || 0, before, 'went straight to the remapped path');
  await app2.close();
});

test('server: retries on 429 honouring Retry-After', async (t) => {
  const S = await boot(); t.after(S.close);
  S.mock.state.failNext = 1;
  const t0 = Date.now();
  const r = await S.json('/api/creator/fanbox/1/posts?o=0');
  assert.equal(r.status, 200); assert.equal(r.body.posts.length, 2); assert.ok(Date.now() - t0 >= 900, 'waited for Retry-After: 1');
});

test('server: SSE stream delivers job snapshots', async (t) => {
  const S = await boot(); t.after(S.close);
  const ac = new AbortController();
  const r = await S.get('/api/events', { signal: ac.signal });
  assert.equal(r.headers.get('content-type'), 'text/event-stream');
  const reader = r.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /event: jobs\ndata: \[\]/);
  await S.post('/api/jobs', { service: 'fanbox', creator: '1', postIds: ['104'] });
  let got = '';
  const t0 = Date.now();
  while (!/"status":"done"/.test(got) && Date.now() - t0 < 8000) got += new TextDecoder().decode((await reader.read()).value);
  assert.match(got, /"creatorName":"Test Artist"/); assert.match(got, /"status":"done"/);
  ac.abort();
});

// --------------------------------------------------------------------------- favorites watch
test('favorites helpers: favTs + favKey', () => {
  assert.equal(favKey({ service: 'fanbox', user: '1', id: '9' }), 'fanbox/1/9');
  assert.equal(favKey({ service: 'fanbox', creator: '2', id: '8' }), 'fanbox/2/8');
  assert.equal(favKey({ id: 42 }), '42');
  assert.equal(favKey(null), null); assert.equal(favKey({}), null);
  assert.equal(favTs({ updated: '2025-06-03T00:00:00Z' }), Date.parse('2025-06-03T00:00:00Z'));
  assert.equal(favTs({ updated: 1750000000 }), 1750000000000, 'epoch seconds are understood');
  assert.equal(favTs({ added: 1750000000000 }), 1750000000000, 'epoch ms are understood');
  assert.equal(favTs({ updated: 'garbage', published: '2024-01-01' }), Date.parse('2024-01-01'));
  assert.equal(favTs({}), 0); assert.equal(favTs(null), 0);
  assert.equal(favTs({ favorited: 42 }), 0, 'a plain count is not a timestamp');
});

test('favorites watch: baseline, new detection, dismiss, persist, SSE', async (t) => {
  const S = await boot(); t.after(S.close);
  await S.post('/api/session', { session: 'sess-abc123' });
  let st = (await S.json('/api/favorites/watch')).body;
  assert.equal(st.enabled, false); assert.equal(st.newCount, 0); assert.equal(st.lastCheck, null);
  // interval is clamped into a sane range, not rejected
  st = (await S.post('/api/favorites/watch', { intervalSec: 1 })).body;
  assert.equal(st.intervalSec, 60);
  assert.equal(st.enabled, false, 'changing the interval alone does not enable the watch');
  // the very first check seeds the baseline instead of flagging everything
  st = (await S.post('/api/favorites/check', {})).body;
  assert.equal(st.newCount, 0); assert.ok(st.lastCheck); assert.equal(st.lastError, null);
  assert.equal((await S.json('/api/favorites?type=post&fresh=1')).body.items.some((x) => x.isNew), false);
  // a favourite added upstream is detected on the next check and flagged in the list
  S.mock.state.favPosts.unshift({ faved_seq: 3, id: '103', service: 'fanbox', user: '1', title: 'Third (hostile content)', added: '2025-07-01T00:00:00', published: '2025-07-01T00:00:00' });
  st = (await S.post('/api/favorites/check', {})).body;
  assert.deepEqual(st.newIds, ['fanbox/1/103']); assert.equal(st.newCount, 1);
  let flagged = (await S.json('/api/favorites?type=post&fresh=1')).body;
  assert.deepEqual(flagged.items.filter((x) => x.isNew).map((x) => x.id), ['103']);
  // dismiss just that one
  st = (await S.post('/api/favorites/dismiss', { ids: ['fanbox/1/103'] })).body;
  assert.equal(st.newCount, 0);
  assert.equal((await S.json('/api/favorites?type=post&fresh=1')).body.items.some((x) => x.isNew), false);
  // re-checking does not re-flag a dismissed favourite
  st = (await S.post('/api/favorites/check', {})).body;
  assert.equal(st.newCount, 0);
  // a second new favourite, then dismiss all
  S.mock.state.favPosts.unshift({ faved_seq: 4, id: '104', service: 'fanbox', user: '1', title: 'Fourth', added: '2025-08-01T00:00:00', published: '2025-08-01T00:00:00' });
  st = (await S.post('/api/favorites/check', {})).body;
  assert.deepEqual(st.newIds, ['fanbox/1/104']);
  st = (await S.post('/api/favorites/dismiss', { all: true })).body;
  assert.equal(st.newCount, 0);
  // the watch state survives on disk
  st = (await S.post('/api/favorites/watch', { enabled: true, intervalSec: 900 })).body;
  assert.equal(st.enabled, true); assert.equal(st.intervalSec, 900);
  const saved = JSON.parse(fs.readFileSync(path.join(S.dir, 'favorites_watch.json'), 'utf8'));
  assert.equal(saved.enabled, true); assert.equal(saved.intervalSec, 900);
  assert.deepEqual(Object.keys(saved.seen).sort(), ['fanbox/1/101', 'fanbox/1/103', 'fanbox/1/104', 'fanbox/1/105']);
  // check errors surface as lastError, not a 500
  await S.post('/api/session', { session: '' });
  st = (await S.post('/api/favorites/check', {})).body;
  assert.match(st.lastError, /session/i); assert.equal(st.newCount, 0);
  assert.equal((await S.post('/api/favorites/dismiss', { ids: 'nope' })).status, 200);
});

test('favorites watch: SSE stream carries favorites events', async (t) => {
  const S = await boot(); t.after(S.close);
  await S.post('/api/session', { session: 'sess-abc123' });
  await S.post('/api/favorites/check', {});                                   // baseline
  const ac = new AbortController();
  const r = await S.get('/api/events', { signal: ac.signal });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let got = dec.decode((await reader.read()).value);
  assert.match(got, /event: favorites/);
  S.mock.state.favPosts.unshift({ faved_seq: 5, id: '102', service: 'fanbox', user: '1', title: 'Second', added: '2025-09-01T00:00:00', published: '2025-09-01T00:00:00' });
  await S.post('/api/favorites/check', {});                                   // broadcast happens during the check
  let events = '';
  const t0 = Date.now();
  while (!/"newCount":1/.test(events) && Date.now() - t0 < 8000) events += dec.decode((await reader.read()).value);
  assert.match(events, /event: favorites/); assert.match(events, /"newIds":\["fanbox\/1\/102"\]/);
  ac.abort();
});

test('favorites watch: flags creators with new uploads', async (t) => {
  const S = await boot(); t.after(S.close);
  await S.post('/api/session', { session: 'sess-abc123' });
  const check = async () => (await S.post('/api/favorites/check', {})).body;
  let st = await check();
  assert.equal(st.newCount, 0, 'first check only records');
  assert.ok(!('creators' in st));
  S.mock.state.favArtists[0].updated = 1800000000;
  st = await check();
  assert.deepEqual(st.newCreatorIds, ['fanbox/1']); assert.equal(st.newCount, 1);
  const items = (await S.json('/api/favorites?type=artist&fresh=1')).body.items;
  assert.deepEqual(items.filter((x) => x.isNew).map((x) => x.id), ['1']);
  assert.equal((await check()).newCount, 1, 'stays flagged until dismissed');
  assert.equal((await S.post('/api/favorites/dismiss', { ids: ['fanbox/1'] })).body.newCount, 0);
  assert.equal((await check()).newCount, 0);
  // a creator favourited later is recorded, not reported as an upload
  S.mock.state.favArtists.push({ faved_seq: 3, id: '3', name: 'Testy McTest', service: 'fanbox', updated: 1800000001 });
  assert.equal((await check()).newCount, 0);
  S.mock.state.favArtists[2].updated += 10;
  assert.deepEqual((await check()).newCreatorIds, ['fanbox/3']);
  assert.equal((await S.post('/api/favorites/dismiss', { all: true })).body.newCount, 0);
});

// --------------------------------------------------------------------------- saved tracking, auto-download, queue
const getPost = (id, user = '1') => ({ service: 'fanbox', creator: user, postIds: [id] });
async function job(S, spec) { const { body } = await S.post('/api/jobs', spec); return S.waitJob(body.id); }

test('saved state: a filtered download does not mark the post saved, and deleted files come back', async (t) => {
  const S = await boot(); t.after(S.close);
  let j = await job(S, { ...getPost('101'), ext: ['zip'] });
  assert.equal(j.files.done, 1);
  assert.deepEqual((await S.json('/api/state/done?service=fanbox&creator=1')).body.done, []);
  assert.equal((await job(S, { ...getPost('101'), ext: ['zip'] })).posts.skipped, 1);
  j = await job(S, getPost('101'));
  assert.equal(j.files.done, 3); assert.equal(j.files.skipped, 1, 'same file name for filtered and full runs');
  assert.equal((await job(S, getPost('101'))).posts.skipped, 1);
  assert.deepEqual((await S.json('/api/state/done?service=fanbox&creator=1')).body.done, ['101']);
  assert.equal((await S.post('/api/library/delete', { path: 'fanbox' })).status, 200);
  assert.deepEqual((await S.json('/api/state/done?service=fanbox&creator=1')).body.done, []);
  assert.equal((await job(S, getPost('101'))).files.done, 4);
});

test('library delete refuses the root and anything outside', async (t) => {
  const S = await boot(); t.after(S.close);
  const outside = path.join(S.dir, 'keep'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'a'), '1');
  fs.symlinkSync(outside, path.join(S.cfg.libraryDir, 'link'));
  for (const p of ['', '/', '..', '../keep', 'link/a', undefined]) assert.ok((await S.post('/api/library/delete', { path: p })).status >= 400, String(p));
  assert.equal((await S.post('/api/library/delete', { path: 'link' })).status, 200, 'the link itself can go');
  assert.ok(fs.existsSync(path.join(outside, 'a')));
});

test('host check: rebinding names are refused without auth', async (t) => {
  const S = await boot({ ALLOWED_HOSTS: 'paw.example.org' }); t.after(S.close);
  const status = (host) => new Promise((res) => http.get({ host: '127.0.0.1', port: new URL(S.base).port, path: '/api/jobs', headers: { Host: host } }, (r) => { r.resume(); res(r.statusCode); }));
  for (const h of ['localhost:3000', '192.168.1.5:3000', '[::1]:3000', 'nas', 'nas.local', 'paw.example.org']) assert.equal(await status(h), 200, h);
  for (const h of ['evil.example', 'localhost.evil.com']) assert.equal(await status(h), 403, h);
});

test('newPostIds ignores older posts that shifted up', () => {
  assert.deepEqual(newPostIds(['n', 'a', 'b'], ['a', 'b']), ['n']);
  assert.deepEqual(newPostIds(['a', 'b', 'old'], ['a', 'b']), []);
  assert.deepEqual(newPostIds(['x', 'y'], []), ['x', 'y']);
});

test('monitor: lists new posts, auto-downloads opted-in creators, notifies', async (t) => {
  const got = [];
  const hook = http.createServer((q, r) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { got.push(JSON.parse(b)); r.end(); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r)); t.after(() => hook.close());
  const S = await boot({ NOTIFY_URL: `http://127.0.0.1:${hook.address().port}/x` }); t.after(S.close);
  await S.post('/api/session', { session: 'sess-abc123' });
  await S.post('/api/favorites/check', {});
  await S.post('/api/favorites/auto', { service: 'fanbox', id: '1', enabled: true });
  S.mock.posts['106'] = { ...S.mock.posts['104'], id: '106', title: 'Brand new' };
  S.mock.order.unshift('106');
  S.mock.state.favArtists[0].updated = 1800000000;
  const st = (await S.post('/api/favorites/check', {})).body;
  assert.deepEqual(st.newPosts, { 'fanbox/1': ['106'] });
  const [j] = (await S.json('/api/jobs')).body.jobs;
  const done = await S.waitJob(j.id);
  assert.equal(done.status, 'done'); assert.equal(done.posts.total, 1); assert.equal(done.files.done, 1);
  assert.match(got[0].message, /Test Artist \(fanbox\): 1 new post, downloading/);
  assert.deepEqual((await S.post('/api/favorites/dismiss', { ids: ['fanbox/1'] })).body.newPosts, {});
  // an expired cookie is reported
  S.mock.state.expired = true;
  assert.equal((await S.post('/api/favorites/check', {})).body.sessionProblem, 'expired');
});

test('jobs: retry failed posts; unfinished jobs resume after a restart', async (t) => {
  const S = await boot({}, { latencyMs: 40 }); t.after(S.close);
  const bad = await job(S, getPost('999'));
  assert.equal(bad.status, 'failed'); assert.deepEqual(bad.failedPosts, ['999']); assert.ok(bad.retryable);
  const again = await S.post(`/api/jobs/${bad.id}/retry`, {});
  assert.equal(again.status, 202); assert.equal((await S.waitJob(again.body.id)).status, 'failed');
  const { body } = await S.post('/api/jobs', { service: 'fanbox', creator: '1', all: true, stopAfterKnown: 1 });
  await S.app.close();
  const app2 = createApp(S.cfg);
  t.after(() => app2.close());
  const addr = await app2.listen();
  for (let i = 0; ; i++) {
    const { jobs } = await (await fetch(`http://127.0.0.1:${addr.port}/api/jobs`)).json();
    const j = jobs.find((x) => x.id === body.id);
    if (j && ['done', 'failed'].includes(j.status)) { assert.equal(j.posts.total, 5); break; }
    assert.ok(i < 300, 'resumed job never finished'); await new Promise((r) => setTimeout(r, 100));
  }
});

test('thumbnails come from the preview host, falling back to the original', async (t) => {
  const seen = [];
  const thumbs = http.createServer((q, r) => { seen.push(q.url); if (q.url.includes('missing')) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'Content-Type': 'image/jpeg' }); r.end('PREVIEW'); });
  await new Promise((r) => thumbs.listen(0, '127.0.0.1', r)); t.after(() => thumbs.close());
  const S = await boot({ PAWCHIVE_THUMBS: `http://127.0.0.1:${thumbs.address().port}` }); t.after(S.close);
  const post = (await S.json('/api/post/fanbox/1/101')).body;
  const img = post.files.find((f) => f.media === 'image');
  assert.match(img.thumb, /^\/t\//); assert.equal(post.thumb, img.thumb);
  assert.equal(await (await fetch(S.base + img.thumb)).text(), 'PREVIEW');
  assert.match(seen[0], /^\/thumbnail\/data\//);
  await new Promise((r) => thumbs.close(r)); thumbs.closeAllConnections?.();
  const fallback = await fetch(S.base + img.thumb);
  assert.equal(fallback.status, 200); assert.notEqual(await fallback.text(), 'PREVIEW');
});

test('thumbnail host defaults to img.pawchive.pw, or follows a custom file host', () => {
  assert.equal(loadConfig({ PAWCHIVE_FILES: 'https://file.pawchive.pw' }).thumbsBase, 'https://img.pawchive.pw');
  assert.equal(loadConfig({}).thumbsBase, 'https://img.pawchive.pw');
  assert.equal(loadConfig({ PAWCHIVE_FILES: 'http://mirror:1' }).thumbsBase, 'http://mirror:1');
});
