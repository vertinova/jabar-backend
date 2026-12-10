const router = require('express').Router();
const { getStats, getLandingData, getPublicEvents, getAnggotaForbasi, clearAnggotaCache } = require('../controllers/dashboard.controller');
const { authenticate, isAdmin } = require('../middleware/auth.middleware');

// Public endpoints for landing page (no auth)
router.get('/landing', getLandingData);
router.get('/events', getPublicEvents);
// Publik: hanya kolom yang tampil di landing. Email, HP, alamat, username, dan nama
// pengurus klub tidak boleh keluar tanpa login (rute API key tetap lengkap).
const KOLOM_PUBLIK = ['id', 'club_name', 'school_name', 'city_name', 'province_name', 'kta_status', 'logo_url'];
router.get('/anggota', (req, res, next) => {
  const kirim = res.json.bind(res);
  res.json = (b) => kirim(Array.isArray(b?.data)
    ? { ...b, data: b.data.map((m) => Object.fromEntries(KOLOM_PUBLIK.map((k) => [k, m[k] ?? null]))) }
    : b);
  return getAnggotaForbasi(req, res, next);
});

// Admin endpoints
router.get('/stats', authenticate, isAdmin, getStats);
router.post('/anggota/refresh', authenticate, isAdmin, clearAnggotaCache);

module.exports = router;
