// Mock Pawchive: API + file host on one port. Used by the tests and the browser check.
import http from 'node:http';
import crypto from 'node:crypto';

export const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex');
const png = (n) => Buffer.concat([PNG, Buffer.from(`pad-${n}`)]);

export async function startMock({ latencyMs = 0, ...state0 } = {}) {
  const files = new Map();
  const add = (buf, ext, name) => {
    const h = sha256(buf), p = `/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}.${ext}`;
    files.set(p, buf);
    return { name, path: p, hash: h };
  };
  const img1 = add(png(1), 'png', 'cover.png'), img2 = add(png(2), 'png', 'b.png'), img3 = add(png(3), 'png', 'c.png');
  const S0icon = png(9);
  const zipf = add(crypto.randomBytes(5000), 'zip', 'bundle.zip');
  const video = add(crypto.randomBytes(300_000), 'mp4', 'clip.mp4');
  const S0video = crypto.randomBytes(60_000);
  const evil = add(Buffer.from('<html><script>window.__pwn=1</script></html>'), 'html', 'evil.html');
  const svg = add(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'), 'svg', 'x.svg');
  const missing = { name: 'gone.png', path: `/ab/cd/${'e'.repeat(64)}.png` };                 // 404 on file host
  const corrupt = { name: 'corrupt.png', path: `/ab/cd/${'f'.repeat(64)}.png` };              // content != hash name
  files.set(corrupt.path, Buffer.from('this does not hash to its name'));
  // deferred video attachment: no /data path, only signed temp URLs on the /d /v hosts (no Range support, like pawchive).
  // Filled in after listen() once the mock's own base URL is known.
  const deferredVideo = {};

  const F = (x) => ({ name: x.name, path: x.path });
  const posts = {
    '101': { id: '101', user: '1', service: 'fanbox', title: 'Hello World', published: '2025-06-01T10:00:00', added: '2025-06-02T00:00:00', tags: ['art', 'wip'],
      content: '<p>First <b>post</b></p>', file: F(img1), attachments: [F(img2), F(zipf), F(video)] },
    '102': { id: '102', user: '1', service: 'fanbox', title: 'Second / "odd" title', published: '2025-05-01T10:00:00', added: '2025-05-02T00:00:00', tags: [],
      content: '', file: null, attachments: [F(img3), F(missing)] },
    '103': { id: '103', user: '1', service: 'fanbox', title: 'Third (hostile content)', published: '2025-04-01T10:00:00', added: '2025-04-02T00:00:00', tags: [],
      content: `<p>hi</p><script>window.__xss=1</script><img src="x" onerror="window.__xss=2"><img src="/data${img1.path}" alt="inline"><img src="https://evil.example/t.png"><a href="javascript:window.__xss=3">bad</a><a href="https://example.com/ok">good</a><iframe src="https://evil.example"></iframe>`,
      file: null, attachments: [F(evil), F(svg), F(corrupt)] },
    '104': { id: '104', user: '1', service: 'fanbox', title: 'Fourth', published: '2024-01-01T10:00:00', added: '2024-01-02T00:00:00', tags: [], content: 'plain text', file: F(img1), attachments: [] },
    '105': { id: '105', user: '1', service: 'fanbox', title: 'Fifth (deferred video)', published: '2024-02-01T10:00:00', added: '2024-02-02T00:00:00', tags: [], content: '', file: null, attachments: [deferredVideo] },
  };
  const order = ['101', '102', '103', '104', '105'];
  const PAGE = 2;
  // account favorites: deliberately NOT sorted by recency so tests can prove the server sorts them
  const favPosts = [
    { faved_seq: 1, id: '105', service: 'fanbox', user: '1', title: 'Fifth (deferred video)', added: '2024-02-02T00:00:00', published: '2024-02-01T10:00:00', updated: '2024-03-01T00:00:00' },
    { faved_seq: 2, id: '101', service: 'fanbox', user: '1', title: 'Hello World', added: '2025-06-02T00:00:00', published: '2025-06-01T10:00:00', updated: '2025-06-03T00:00:00' },
  ];
  const favArtists = [
    { faved_seq: 1, id: '1', name: 'Test Artist', service: 'fanbox', updated: 1700000000 },
    { faved_seq: 2, id: '2', name: 'Other Person', service: 'patreon', updated: 1750000000 },
  ];
  const creators = [
    { id: '1', name: 'Test Artist', service: 'fanbox', favorited: 42, updated: 1700000000 },
    { id: '2', name: 'Other Person', service: 'patreon', favorited: 7, updated: 1700000001 },
    { id: '3', name: 'Testy McTest', service: 'fanbox', favorited: 1, updated: 1700000002 },
  ];
  const state = { calls: new Map(), failNext: 0, moveHash: false, failFancards: false, broken: false, htmlSpec: false, pawchiveSpec: false, favPosts, favArtists, ...state0 };
  const bump = (k) => state.calls.set(k, (state.calls.get(k) || 0) + 1);
  const spec = (moved, pawchive) => ({ openapi: '3.0.0', servers: [{ url: '/api/v1' }], paths: {
    '/creators': { get: { summary: 'List All Creators' } }, '/posts': { get: { summary: 'List recent posts' } },
    // pawchive.pw lists creator posts without a /posts suffix
    [pawchive ? '/{service}/user/{creator_id}' : '/{service}/user/{id}/posts']: { get: { summary: 'Get a list of creator posts' } }, '/{service}/user/{id}/post/{post_id}': { get: { summary: 'Get a specific post' } },
    '/{service}/user/{id}/post/{post_id}/revisions': { get: { summary: "List a Post's Revisions" } }, '/{service}/user/{id}/post/{post_id}/comments': { get: { summary: "List a post's comments" } },
    '/{service}/user/{id}/profile': { get: { summary: 'Get a creator' } }, '/{service}/user/{id}/links': { get: { summary: "Get a creator's linked accounts" } }, '/{service}/user/{id}/tags': { get: { summary: "Get a creator's tags" } },
    '/{service}/user/{id}/announcements': { get: { summary: 'Get creator announcements' } }, '/{service}/user/{id}/fancards': { get: { summary: 'Get fancards by creator, fanbox only' } },
    [moved ? '/lookup/search_hash/{hash}' : '/search_hash/{file_hash}']: { get: { summary: 'Lookup file by hash' } }, '/account/favorites': { get: { summary: 'List Account Favorites' } }, '/app_version': { get: { summary: 'Git Commit Hash' } } } });
  // pawchive.pw serves the Swagger UI HTML page with the spec embedded in an inline script
  const htmlWrap = (s) => `<!DOCTYPE html><html><head><title>SwaggerUI</title></head><body><div id="swagger-ui"></div><script>window.onload = () => { var swagger_spec = ${JSON.stringify(s)}; };</script></body></html>`;

  const server = http.createServer(async (req, res) => {
    if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const send = (status, body, headers = {}) => { const b = Buffer.from(JSON.stringify(body)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length, ...headers }); res.end(b); };
    bump(p);
    if (p.startsWith('/api/v1/')) state.lastCookie = req.headers.cookie ?? null;
    if (p.startsWith('/data/')) {
      const buf = files.get(p.slice(5));
      if (!buf) { res.writeHead(404); return res.end(); }
      const ext = p.split('.').pop();
      const type = { png: 'image/png', zip: 'application/zip', mp4: 'video/mp4', html: 'text/html', svg: 'image/svg+xml' }[ext] || 'application/octet-stream';
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m) {
        const start = m[1] === '' ? Math.max(0, buf.length - Number(m[2])) : Number(m[1]);
        const end = m[1] === '' || m[2] === '' ? buf.length - 1 : Math.min(Number(m[2]), buf.length - 1);
        if (start >= buf.length) { res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` }); return res.end(); }
        res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' });
        return res.end(buf.subarray(start, end + 1));
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Accept-Ranges': 'bytes', ETag: `"${sha256(buf).slice(0, 12)}"` });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    if (state.broken && p.startsWith('/api/v1/')) return send(500, { error: 'boom' });
    if (state.failNext > 0 && p.startsWith('/api/v1/')) { state.failNext--; return send(429, { error: 'slow down' }, { 'Retry-After': '1' }); }
    if (p === '/api/swagger_schema') {
      const s = spec(state.moveHash, state.pawchiveSpec);
      const body = state.htmlSpec ? htmlWrap(s) : JSON.stringify(s);
      res.writeHead(200, { 'Content-Type': state.htmlSpec ? 'text/html; charset=utf-8' : 'application/json', 'Content-Length': Buffer.byteLength(body) });
      return res.end(body);
    }
    let m;
    if (p.startsWith('/d/') || p.startsWith('/v/')) {
      const buf = S0video;
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': buf.length, 'Accept-Ranges': 'none', 'Cache-Control': 'private, no-store' });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    if ((m = /^\/(icons|banners)\/([\w-]+)\/([\w.@-]+)$/.exec(p))) {
      if (m[3] === '3') { res.writeHead(204); return res.end(); }
      if (m[3] === 'nope') { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': S0icon.length, 'Cache-Control': 'public, max-age=86400' });
      return res.end(req.method === 'HEAD' ? undefined : S0icon);
    }
    if (p === '/api/v1/account/favorites') {
      if (!state.lastCookie || state.expired) return send(401, { error: 'login' });
      const type = url.searchParams.get('type');
      return send(200, type === 'post' ? state.favPosts : state.favArtists);
    }
    if (p === '/api/v1/creators') return send(200, creators);
    if ((m = /^\/api\/v1\/(\w+)\/user\/([^/]+)\/posts$/.exec(p))) {
      const o = Number(url.searchParams.get('o') || 0), q = (url.searchParams.get('q') || '').toLowerCase();
      let ids = order.filter((i) => !q || posts[i].title.toLowerCase().includes(q));
      return send(200, ids.slice(o, o + PAGE).map((i) => ({ ...posts[i], content: undefined })));
    }
    // pawchive-style spec: creator posts live at /{service}/user/{creator_id} (no /posts suffix)
    if ((m = /^\/api\/v1\/(\w+)\/user\/([^/]+)$/.exec(p))) {
      const o = Number(url.searchParams.get('o') || 0), q = (url.searchParams.get('q') || '').toLowerCase();
      let ids = order.filter((i) => !q || posts[i].title.toLowerCase().includes(q));
      return send(200, ids.slice(o, o + PAGE).map((i) => ({ ...posts[i], content: undefined })));
    }
    if ((m = /^\/api\/v1\/(\w+)\/user\/([^/]+)\/post\/([^/]+)$/.exec(p))) {
      const post = posts[m[3]];
      if (!post) return send(404, { error: 'nope' });
      // post 101 uses the wrapped shape (attachments hoisted to the top level) to exercise unwrapPost
      if (m[3] === '101') return send(200, { post: { ...post, attachments: [] }, attachments: post.attachments, previews: [] });
      return send(200, post);
    }
    if ((m = /^\/api\/v1\/(\w+)\/user\/([^/]+)\/post\/([^/]+)\/comments$/.exec(p))) return send(200, [{ id: 1, user: 'fan', content: 'nice one', published: '2025-06-02T00:00:00' }]);
    if ((m = /^\/api\/v1\/(\w+)\/user\/([^/]+)\/post\/([^/]+)\/revisions$/.exec(p))) return send(200, [{ revision_id: 1, title: 'v1', edited: '2025-06-01T00:00:00' }]);
    if ((m = /^\/api\/v1\/(\w+)\/user\/([^/]+)\/(profile|links|tags|announcements|fancards)$/.exec(p))) {
      if (m[3] === 'profile') return send(200, { id: m[2], name: m[2] === '1' ? 'Test Artist' : `Creator ${m[2]}`, service: m[1], post_count: 4 });
      if (m[3] === 'links') return send(200, [{ url: 'https://example.com/a', title: 'Site' }]);
      if (m[3] === 'tags') return send(200, [{ tag: 'art', post_count: 3 }]);
      if (m[3] === 'announcements') return send(200, [{ content: 'Hello <b>fans</b>', published: '2025-01-01' }]);
      if (state.failFancards) return send(500, { error: 'x' });
      return send(200, [{ id: '9', file: { path: img1.path } }]);
    }
    if ((m = /^\/api\/v1\/search_hash\/([0-9a-f]{64})$/.exec(p)) && !state.moveHash) return send(200, { id: 'x', posts: [{ service: 'fanbox', user: '1', id: '101' }] });
    if ((m = /^\/api\/v1\/lookup\/search_hash\/([0-9a-f]{64})$/.exec(p)) && state.moveHash) return send(200, { id: 'moved', posts: [] });
    return send(404, { error: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  Object.assign(deferredVideo, { name: 'deferred-clip.mp4', deferred: true,
    temp_url: `${base}/v/9f/deferred-clip.mp4?e=1893456000&s=d34db33f`,
    temp_download_url: `${base}/d/9f/deferred-clip.mp4?e=1893456000&s=d34db33f`,
    temp_expires: '2030-01-01T00:00:00+00:00' });
  return { base, state, files, posts, order, assets: { img1, img2, img3, zipf, video, evil, svg, missing, corrupt, deferredVideo, S0video, S0icon }, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}
