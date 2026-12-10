const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
process.env.FORBASI_API_KEY = 'k';
const T = require('../src/lib/forbasiBerkasTtd');

const qs = (u) => new URL(u, 'http://x').searchParams;

test('tanda tangan sah, kedaluwarsa, diubah', () => {
  const u = T.urlProxyTertanda('kta_files/a b.png');
  const q = qs(u);
  assert.ok(T.verifikasiTtd('kta_files/a b.png', q.get('e'), q.get('s')));
  assert.ok(!T.verifikasiTtd('kta_files/lain.png', q.get('e'), q.get('s')));
  assert.ok(!T.verifikasiTtd('kta_files/a b.png', q.get('e'), 'x' + q.get('s').slice(1)));
  assert.ok(!T.verifikasiTtd('kta_files/a b.png', Number(q.get('e')) + 3600, q.get('s')));
  const lewat = 1000;
  assert.ok(!T.verifikasiTtd('r', lewat, 'abc'));
});

test('penulis ulang JSON', () => {
  const tertanda = T.urlProxyTertanda('x/y.png');
  const d = new Date();
  const buf = Buffer.from('a');
  const siklus = { a: 1 }; siklus.diri = siklus;
  const out = T.tulisUlangUrlPb({
    user: { avatar: 'https://forbasi.or.id/uploads/kta_files/a.png' },
    list: [{ foto: '/api/forbasi-berkas/p/q.jpg' }, 'https://www.forbasi.or.id/uploads/z.png'],
    ok: tertanda, lain: 'https://contoh.com/uploads/a.png', teks: 'halo', n: 3, d, buf, siklus,
  });
  for (const v of [out.user.avatar, out.list[0].foto, out.list[1]]) {
    const q = qs(v);
    assert.ok(v.startsWith('/api/forbasi-berkas/') && q.get('e') && q.get('s'));
  }
  assert.equal(out.ok, tertanda);
  assert.equal(out.lain, 'https://contoh.com/uploads/a.png');
  assert.equal(out.teks, 'halo');
  assert.equal(out.d, d);
  assert.equal(out.buf, buf);
});

test('rute: tanpa tanda tangan 403 tanpa fetch PB, bertanda tangan diteruskan', async () => {
  const asli = global.fetch;
  let dipanggil = [];
  const realFetch = asli;
  global.fetch = (u, o) => (String(u).startsWith('http://127.0.0.1:') ? realFetch(u, o) : (dipanggil.push([String(u), o.headers['X-API-Key']]), Promise.resolve(new Response('img', { status: 200, headers: { 'content-type': 'image/png' } }))));
  const app = express();
  app.use('/api/forbasi-berkas', require('../src/routes/forbasiBerkas.routes'));
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r1 = await fetch(`${base}/api/forbasi-berkas/kta_files/a.png`);
    assert.equal(r1.status, 403);
    assert.equal(dipanggil.length, 0);
    const r2 = await fetch(base + T.urlProxyTertanda('kta_files/a.png'));
    assert.equal(r2.status, 200);
    assert.equal(await r2.text(), 'img');
    assert.equal(dipanggil.length, 1);
    assert.match(dipanggil[0][0], /\/uploads\/kta_files\/a\.png$/);
    assert.equal(dipanggil[0][1], 'k');
    // Nama berkas nyata berisi angka 0 (timestamp) dan spasi: harus tetap diteruskan.
    const r3 = await fetch(base + T.urlProxyTertanda('kta_files/kta_1782806419852_b2076 e5f8.jpeg'));
    assert.equal(r3.status, 200);
    assert.match(dipanggil[1][0], /\/uploads\/kta_files\/kta_1782806419852_b2076%20e5f8\.jpeg$/);
  } finally { global.fetch = asli; srv.close(); }
});
