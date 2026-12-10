const crypto = require('crypto');

/* Kunci tanda tangan URL proxy berkas PB. shortcut: tanpa kedua env, kunci acak per proses
   (URL lama tidak sah setelah restart); isi FORBASI_BERKAS_SIGN_KEY atau JWT_SECRET di produksi. */
const KUNCI = crypto
  .createHmac('sha256', process.env.FORBASI_BERKAS_SIGN_KEY || process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'))
  .update('jabar-forbasi-berkas-v1')
  .digest();

const tandai = (rel, e) => crypto.createHmac('sha256', KUNCI).update(`${rel}|${e}`).digest('base64url').slice(0, 32);

/** rel = lintasan di bawah /uploads PB (sudah didekode). */
function urlProxyTertanda(rel) {
  // Dibulatkan ke jam supaya URL stabil dan bisa di-cache browser.
  const e = Math.ceil((Math.floor(Date.now() / 1000) + 12 * 3600) / 3600) * 3600;
  const path = rel.split('/').map(encodeURIComponent).join('/');
  return `/api/forbasi-berkas/${path}?e=${e}&s=${tandai(rel, e)}`;
}

function verifikasiTtd(rel, e, s) {
  const exp = Number(e);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000 || typeof s !== 'string') return false;
  const a = Buffer.from(tandai(rel, exp));
  const b = Buffer.from(s);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const RE_URL_PB = /^(?:https?:\/\/(?:www\.)?forbasi\.or\.id\/uploads|\/api\/forbasi-berkas)\/([^?#]+)$/i;
const dekode = (x) => { try { return decodeURIComponent(x); } catch { return x; } };

/** Salin objek/array dengan semua string URL berkas PB tak bertanda tangan ditulis ulang bertanda tangan. */
function tulisUlangUrlPb(nilai, lihat = new WeakSet()) {
  if (typeof nilai === 'string') {
    const m = nilai.match(RE_URL_PB);
    return m ? urlProxyTertanda(m[1].split('/').map(dekode).join('/')) : nilai;
  }
  if (!nilai || typeof nilai !== 'object' || lihat.has(nilai)) return nilai;
  const proto = Object.getPrototypeOf(nilai);
  if (!Array.isArray(nilai) && proto !== Object.prototype && proto !== null) return nilai; // Buffer, Date, dll.
  lihat.add(nilai);
  if (Array.isArray(nilai)) return nilai.map((v) => tulisUlangUrlPb(v, lihat));
  const hasil = {};
  for (const k of Object.keys(nilai)) hasil[k] = tulisUlangUrlPb(nilai[k], lihat);
  return hasil;
}

function middlewareJsonPb(req, res, next) {
  const asli = res.json.bind(res);
  res.json = (body) => asli(tulisUlangUrlPb(body));
  next();
}

module.exports = { urlProxyTertanda, verifikasiTtd, tulisUlangUrlPb, middlewareJsonPb };
