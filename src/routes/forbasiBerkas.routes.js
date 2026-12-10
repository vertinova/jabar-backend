const express = require('express');
const { Readable } = require('stream');
const { fetchBerkasPb } = require('../lib/forbasi');
const { verifikasiTtd } = require('../lib/forbasiBerkasTtd');

const router = express.Router();

/* Proxy baca-saja ke /uploads PB (dikunci; butuh API key). Hanya GET dan hanya
   di bawah /uploads PB, bukan URL bebas.
   Hanya melayani URL bertanda tangan Jabar sendiri (?e=&s=). */
// shortcut: pembatas laju di memori per proses dan per IP, ganti ke penyimpanan bersama bila Jabar jalan multi-proses.
const BATAS = 300;
const JENDELA_MS = 10 * 60 * 1000;
const hitung = new Map();
const batasLaju = (req, res, next) => {
  const now = Date.now();
  for (const [k, v] of hitung) if (v.reset < now) hitung.delete(k);
  // Di balik Cloudflare Tunnel + nginx tanpa trust proxy, req.ip sama untuk semua pengunjung.
  const ip = req.get('cf-connecting-ip') || req.ip;
  const v = hitung.get(ip) || { n: 0, reset: now + JENDELA_MS };
  v.n += 1;
  hitung.set(ip, v);
  if (v.n > BATAS) return res.status(429).json({ error: 'Terlalu banyak permintaan' });
  next();
};

router.get('/*rel', batasLaju, async (req, res) => {
  const rel = [].concat(req.params.rel).join('/');
  if (!verifikasiTtd(rel, req.query.e, req.query.s)) return res.status(403).json({ error: 'Tautan tidak sah atau kedaluwarsa' });
  try {
    const pb = await fetchBerkasPb(rel);
    if (!pb) return res.status(400).json({ error: 'Lintasan tidak valid' });
    res.status(pb.status);
    for (const h of ['content-type', 'content-length']) {
      const v = pb.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.setHeader('Cache-Control', 'private, max-age=600');
    if (!pb.body) return res.end();
    Readable.fromWeb(pb.body).on('error', () => res.destroy()).pipe(res);
  } catch {
    if (!res.headersSent) res.status(502).json({ error: 'Gagal mengambil berkas dari FORBASI pusat' });
    else res.destroy();
  }
});

module.exports = router;
