import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { zipStream } from '../server.js';

const tmp = fs.mkdtempSync(path.join(process.env.TEST_TMP || os.tmpdir(), 'pwzip-'));
const PY = `import zipfile,sys,json,hashlib
z=zipfile.ZipFile(sys.argv[1]); bad=z.testzip()
print(json.dumps({"bad":bad,"n":len(z.infolist()),"files":{i.filename:hashlib.sha256(z.read(i)).hexdigest() for i in z.infolist()[:50]}}))`;
const havePy = spawnSync('python3', ['-V']).status === 0;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function collect(gen) { const parts = []; for await (const c of gen) parts.push(Buffer.from(c)); return Buffer.concat(parts); }
function pyCheck(buf, name = 'x.zip') {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, buf);
  const r = spawnSync('python3', ['-I', '-c', PY, f], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const entry = (name, data, size = data.length) => ({ name, open: async () => ({ size, body: [data.subarray(0, 3), data.subarray(3)] }) });

for (const force of [false, true]) {
  test(`zip is valid for Python (forceZip64=${force})`, { skip: !havePy }, async () => {
    const a = crypto.randomBytes(100_000), b = Buffer.from('héllo wörld ✓'), empty = Buffer.alloc(0);
    const skipped = [];
    const buf = await collect(zipStream([
      entry('a.bin', a), entry('dir/ünï cödé ✓.txt', b), entry('empty.txt', empty, 0), entry('unknown-size.bin', a, null),
      { name: 'boom.bin', open: async () => { throw new Error('HTTP 404'); } },
    ], { forceZip64: force, onSkip: (e, err) => skipped.push([e.name, err.message]) }));
    const r = pyCheck(buf, `n${force}.zip`);
    assert.equal(r.bad, null);
    assert.deepEqual(Object.keys(r.files), ['a.bin', 'dir/ünï cödé ✓.txt', 'empty.txt', 'unknown-size.bin']);
    assert.equal(r.files['a.bin'], sha(a)); assert.equal(r.files['dir/ünï cödé ✓.txt'], sha(b));
    assert.equal(r.files['empty.txt'], sha(empty)); assert.equal(r.files['unknown-size.bin'], sha(a));
    assert.deepEqual(skipped, [['boom.bin', 'HTTP 404']]);
  });
}

test('an empty archive is still a valid zip', { skip: !havePy }, async () => {
  const r = pyCheck(await collect(zipStream([])), 'empty.zip');
  assert.equal(r.n, 0);
});

test('70,000 entries switch the end record to ZIP64', { skip: !havePy }, async () => {
  async function* many() { for (let i = 0; i < 70_000; i++) yield entry(`f${i}.txt`, Buffer.from('x')); }
  const buf = await collect(zipStream(many()));
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])), 'zip64 end-of-central-directory record present');
  const r = pyCheck(buf, 'many.zip');
  assert.equal(r.n, 70_000); assert.equal(r.bad, null);
});

test('a >4 GiB entry and a following entry use ZIP64 sizes and offsets (structural check)', { skip: !process.env.SLOW }, async () => {
  const CH = Buffer.alloc(16 * 1024 * 1024, 7), N = 257, total = CH.length * N;
  assert.ok(total > 2 ** 32);
  let crc = 0; for (let i = 0; i < N; i++) crc = zlib.crc32(CH, crc);
  const bigEntry = { name: 'big.bin', open: async () => ({ size: total, body: (async function* () { for (let i = 0; i < N; i++) yield CH; })() }) };
  const small = [];
  let seenBig = false;
  for await (const c of zipStream([bigEntry, entry('after.txt', Buffer.from('hello'))])) { if (c.length >= CH.length) seenBig = true; else if (seenBig) small.push(Buffer.from(c)); }
  const tail = Buffer.concat(small);
  let o = 0;
  assert.equal(tail.readUInt32LE(o), 0x08074b50); assert.equal(tail.readUInt32LE(o + 4) >>> 0, crc >>> 0);
  assert.equal(tail.readBigUInt64LE(o + 8), BigInt(total)); assert.equal(tail.readBigUInt64LE(o + 16), BigInt(total));
  // After the big entry's data descriptor: the second entry (small, but its offset is past 4 GiB), then the central directory.
  const secondLocalOffset = 30 + 7 + 20 + total + 24;
  assert.ok(secondLocalOffset > 2 ** 32);
  const cdPos = tail.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(cdPos > 0);
  // first central header: sizes saturated, extra carries both sizes
  assert.equal(tail.readUInt32LE(cdPos + 20), 0xFFFFFFFF); assert.equal(tail.readUInt32LE(cdPos + 24), 0xFFFFFFFF);
  const ex1 = cdPos + 46 + 7;
  assert.equal(tail.readUInt16LE(ex1), 1); assert.equal(tail.readUInt16LE(ex1 + 2), 16); assert.equal(tail.readBigUInt64LE(ex1 + 4), BigInt(total));
  // second central header: small sizes, offset saturated, extra carries only the offset
  const cd2 = ex1 + 20;
  assert.equal(tail.readUInt32LE(cd2), 0x02014b50); assert.equal(tail.readUInt32LE(cd2 + 20), 5); assert.equal(tail.readUInt32LE(cd2 + 42), 0xFFFFFFFF);
  const ex2 = cd2 + 46 + 9;
  assert.equal(tail.readUInt16LE(ex2 + 2), 8); assert.equal(tail.readBigUInt64LE(ex2 + 4), BigInt(secondLocalOffset));
  assert.ok(tail.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])), 'zip64 EOCD present');
});
