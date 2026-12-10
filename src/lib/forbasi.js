/**
 * FORBASI API Integration Service
 * Fetches pengda & pengcab data from forbasi.or.id
 */

const FORBASI_API_URL = process.env.FORBASI_API_URL || 'https://forbasi.or.id/api/regional/jabar';
const FORBASI_API_KEY = process.env.FORBASI_API_KEY || '';

/**
 * Integrasi FORBASI aktif hanya jika API key terisi.
 * Di dev lokal key sengaja dikosongkan (lihat .env), jadi semua call
 * di-skip supaya tidak spam 401 Unauthorized ke server produksi.
 */
function isForbasiConfigured() {
  return Boolean(FORBASI_API_KEY);
}

/**
 * Fetch all pengcab Jawa Barat from FORBASI API
 */
async function fetchPengcabFromForbasi() {
  if (!isForbasiConfigured()) return { total: 0, data: [] };

  const url = `${FORBASI_API_URL}/accounts?role=pengcab&per_page=100`;

  const response = await fetch(url, {
    headers: { 'X-API-Key': FORBASI_API_KEY }
  });
  if (!response.ok) {
    throw new Error(`FORBASI API error: ${response.status} ${response.statusText}`);
  }

  const result = await response.json();
  if (!result.success) {
    throw new Error(`FORBASI API returned error: ${result.error || 'Unknown error'}`);
  }

  return {
    total: result.total,
    data: result.data || []
  };
}

/**
 * Fetch detail of a specific pengcab account by username (v3.0)
 */
async function fetchPengcabDetail(username) {
  if (!isForbasiConfigured()) return null;

  const url = `${FORBASI_API_URL}/account?username=${encodeURIComponent(username)}`;

  const response = await fetch(url, {
    headers: { 'X-API-Key': FORBASI_API_KEY }
  });
  if (!response.ok) {
    throw new Error(`FORBASI API error: ${response.status} ${response.statusText}`);
  }

  const result = await response.json();
  if (!result.success) {
    throw new Error(`FORBASI API returned error: ${result.error || 'Unknown error'}`);
  }

  return result.data || result.user || null;
}

/**
 * Verify login credentials against FORBASI API (v3.0)
 * Returns user data if login is successful, throws error with message if failed
 */
async function verifyForbasiLogin(username, password) {
  // Integrasi mati — biarkan caller pakai pesan default ("password salah"),
  // jangan bocorkan detail konfigurasi ke response login.
  if (!isForbasiConfigured()) {
    return { success: false, error: null };
  }

  const url = `${FORBASI_API_URL}/login`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': FORBASI_API_KEY
    },
    body: JSON.stringify({ username, password })
  });

  // API may return non-200 for invalid credentials
  const result = await response.json().catch(() => null);
  if (!result || !result.success) {
    // Return error info if available
    return { success: false, error: result?.error || 'Login gagal' };
  }

  return { success: true, user: result.user || result.data || null };
}

/**
 * Fetch all accounts from FORBASI API (v3.0)
 * Fetches ALL pages to get complete data
 * @param {Object} options - { role, search, page, per_page }
 */
async function fetchForbasiAccounts(options = {}) {
  if (!isForbasiConfigured()) return [];

  const allAccounts = [];
  let page = 1;
  let hasMore = true;
  
  while (hasMore) {
    const params = new URLSearchParams();
    if (options.role) params.append('role', options.role);
    if (options.search) params.append('search', options.search);
    params.append('page', page);
    params.append('per_page', options.per_page || 200);

    const response = await fetch(`${FORBASI_API_URL}/accounts?${params}`, {
      headers: { 'X-API-Key': FORBASI_API_KEY }
    });
    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after');
      throw new Error(`FORBASI accounts API error: ${response.status} ${response.statusText}${retryAfter ? ` (retry after ${retryAfter}s)` : ''}`);
    }

    const result = await response.json().catch(() => null);

    if (!result || !result.success) {
      throw new Error(result?.message || result?.error || 'FORBASI accounts API returned invalid response');
    }

    if (!Array.isArray(result.data) || result.data.length === 0) {
      hasMore = false;
    } else {
      allAccounts.push(...result.data);
      // Check if we got less than per_page (last page) or reached total
      if (result.data.length < (options.per_page || 200)) {
        hasMore = false;
      } else {
        page++;
      }
    }
  }
  
  return allAccounts;
}

/**
 * Fetch semua anggota beserta riwayat KTA-nya dalam SATU request.
 *
 * Menggantikan pola lama: /accounts lalu /account?username= sekali per
 * anggota (~710 request beruntun tiap penyegaran cache), yang menghabiskan
 * jatah rate limit FORBASI sehingga sinkronisasi gagal diam-diam.
 *
 * Bentuk tiap item = akun (superset /accounts) + properti `kta` berisi
 * array riwayat KTA. Anggota tanpa KTA tetap dikembalikan dengan kta: [].
 */
async function fetchForbasiMembersKta() {
  if (!isForbasiConfigured()) return [];

  const response = await fetch(`${FORBASI_API_URL}/members-kta`, {
    headers: { 'X-API-Key': FORBASI_API_KEY }
  });
  if (!response.ok) {
    const retryAfter = response.headers.get('retry-after');
    throw new Error(`FORBASI members-kta API error: ${response.status} ${response.statusText}${retryAfter ? ` (retry after ${retryAfter}s)` : ''}`);
  }

  const result = await response.json().catch(() => null);
  if (!result || !result.success || !Array.isArray(result.data)) {
    throw new Error(result?.message || result?.error || 'FORBASI members-kta API returned invalid response');
  }

  return result.data;
}

/**
 * Fetch klub peserta Kejurda FORBASI pusat — nama klub, asal sekolah, logo.
 *
 * Dipakai halaman publik situs Jabar. Penyaringannya dikerjakan di pusat
 * (pendaftaran mandiri yang sudah lunas dan tidak ditolak) dan barisnya sudah
 * digabung per klub di sana, jadi di sini tidak ada lagi yang perlu dibereskan.
 *
 * Balasannya juga memuat `categories`: seluruh nomor lomba yang berpeserta
 * beserta jumlah klubnya, apa pun penyaring yang sedang dipakai. Itu yang
 * mengisi dialog pemilihan sebelum sinkronisasi dijalankan.
 *
 * @param {Object} [options] - { eventId, categoryIds } keduanya opsional;
 *   kosong berarti seluruh event dan seluruh nomor lomba.
 */
async function fetchKejurdaKlub(options = {}) {
  if (!isForbasiConfigured()) return { total: 0, data: [], categories: [] };

  const params = new URLSearchParams();
  if (options.eventId) params.append('event_id', options.eventId);
  if (Array.isArray(options.categoryIds) && options.categoryIds.length) {
    params.append('category_ids', options.categoryIds.join(','));
  }
  const qs = params.toString();
  const url = `${FORBASI_API_URL}/kejurda-klub${qs ? `?${qs}` : ''}`;

  const response = await fetch(url, { headers: { 'X-API-Key': FORBASI_API_KEY } });
  if (!response.ok) {
    const retryAfter = response.headers.get('retry-after');
    throw new Error(`FORBASI kejurda-klub API error: ${response.status} ${response.statusText}${retryAfter ? ` (retry after ${retryAfter}s)` : ''}`);
  }

  const result = await response.json().catch(() => null);
  if (!result || !result.success || !Array.isArray(result.data)) {
    throw new Error(result?.message || result?.error || 'FORBASI kejurda-klub API returned invalid response');
  }

  /* Logo tetap dilewatkan fixForbasiFileUrl. Endpoint barunya sudah menerbitkan
     URL yang benar dan pembetul ini membiarkan URL benar apa adanya — gunanya
     sebagai jaring kalau suatu saat jalurnya berubah lagi. */
  return {
    total: result.total ?? result.data.length,
    categories: Array.isArray(result.categories) ? result.categories : [],
    data: result.data.map((k) => ({
      club_name: k.club_name,
      school_name: k.school_name || null,
      logo_url: fixForbasiFileUrl(k.logo_url),
    })),
  };
}

/**
 * Fetch single account detail from FORBASI API (v3.0)
 */
async function fetchForbasiAccount(identifier) {
  if (!isForbasiConfigured()) return null;

  const param = typeof identifier === 'number' ? `id=${identifier}` : `username=${encodeURIComponent(identifier)}`;
  const url = `${FORBASI_API_URL}/account?${param}`;

  const response = await fetch(url, {
    headers: { 'X-API-Key': FORBASI_API_KEY }
  });
  const result = await response.json().catch(() => null);
  if (!result || !result.success) return null;
  return result.data || result.user || null;
}

/**
 * Update profile via FORBASI API (v3.0)
 * @param {number} id - FORBASI user ID
 * @param {Object} fields - { club_name, email, phone, address, school_name }
 */
async function updateForbasiProfile(id, fields) {
  if (!isForbasiConfigured()) {
    return { success: false, error: 'Integrasi FORBASI tidak aktif' };
  }

  const url = `${FORBASI_API_URL}/update-profile`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': FORBASI_API_KEY },
    body: JSON.stringify({ id, ...fields })
  });
  const result = await response.json().catch(() => null);
  return result;
}

/**
 * Change password via FORBASI API (v3.0)
 */
async function changeForbasiPassword(id, oldPassword, newPassword) {
  if (!isForbasiConfigured()) {
    return { success: false, error: 'Integrasi FORBASI tidak aktif' };
  }

  const url = `${FORBASI_API_URL}/change-password`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': FORBASI_API_KEY },
    body: JSON.stringify({ id, old_password: oldPassword, new_password: newPassword })
  });
  const result = await response.json().catch(() => null);
  return result;
}

/**
 * Reset password via FORBASI API (admin level, tanpa password lama)
 */
async function resetForbasiPassword(id, newPassword) {
  if (!isForbasiConfigured()) {
    return { success: false, error: 'Integrasi FORBASI tidak aktif' };
  }

  const url = `${FORBASI_API_URL}?action=reset_password`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': FORBASI_API_KEY },
    body: JSON.stringify({ id, new_password: newPassword })
  });
  const result = await response.json().catch(() => null);
  return result || { success: false, error: 'Respons FORBASI tidak valid' };
}

/**
 * Map FORBASI API data to our Pengcab model format
 */
function mapForbasiToPengcab(apiData) {
  return {
    forbasiId: apiData.id,
    nama: apiData.club_name,
    kota: apiData.city_name || apiData.region || '',
    email: apiData.email || null,
    phone: apiData.phone || null,
    username: apiData.username || null,
    status: 'AKTIF',
  };
}

/**
 * Fix FORBASI file URLs — API returns paths missing /uploads/ directory.
 * e.g. .../forbasi/php/kta_files/... → .../forbasi/php/uploads/kta_files/...
 */
function fixForbasiFileUrl(url) {
  return keProxyBerkasPb(fixForbasiFileUrlAsli(url));
}

/* /uploads PB dikunci; berkasnya diambil lewat rute /api/forbasi-berkas yang membawa API key. */
const RE_UPLOADS_PB = /^https?:\/\/(?:www\.)?forbasi\.or\.id\/uploads\/(.+)$/i;
function keProxyBerkasPb(url) {
  if (typeof url !== 'string') return url;
  const m = url.match(RE_UPLOADS_PB);
  return m ? `/api/forbasi-berkas/${m[1]}` : url;
}

/** rel di bawah /uploads PB untuk URL PB atau URL proxy; null bila bukan. */
function relBerkasPb(url) {
  if (typeof url !== 'string') return null;
  const m = url.match(RE_UPLOADS_PB) || url.match(/^\/api\/forbasi-berkas\/(.+)$/);
  return m ? m[1] : null;
}

function decodeSafe(x) { try { return decodeURIComponent(x); } catch { return x; } }

/** Ambil berkas dari /uploads PB dengan API key. rel ditolak bila mengandung '..'. */
async function fetchBerkasPb(rel, signal) {
  // rel bisa sudah ter-decode (param rute Express) atau masih ter-encode (dari URL tersimpan).
  const dec = decodeSafe(String(rel || ''));
  if (!dec || dec.includes('..') || dec.includes('\\') || dec.includes('\0')) return null;
  const path = dec.split('/').map(encodeURIComponent).join('/');
  const base = new URL(FORBASI_API_URL).origin;
  return fetch(`${base}/uploads/${path}`, { headers: { 'X-API-Key': FORBASI_API_KEY }, redirect: 'error', signal });
}

function fixForbasiFileUrlAsli(url) {
  if (!url || typeof url !== 'string') return url;
  let fixed = url.trim().replace(/\\/g, '/');

  // Upgrade http to https to prevent mixed content errors
  fixed = fixed.replace(/^http:\/\//i, 'https://');
  if (fixed.startsWith('//')) fixed = `https:${fixed}`;
  if (fixed.startsWith('/uploads/')) fixed = `https://forbasi.or.id${fixed}`;
  if (fixed.startsWith('uploads/')) fixed = `https://forbasi.or.id/${fixed}`;
  if (fixed.startsWith('/kta_files/')) fixed = `https://forbasi.or.id/uploads${fixed}`;
  if (fixed.startsWith('kta_files/')) fixed = `https://forbasi.or.id/uploads/${fixed}`;
  if (fixed.startsWith('/generated_kta')) fixed = `https://forbasi.or.id/uploads${fixed}`;
  if (fixed.startsWith('generated_kta')) fixed = `https://forbasi.or.id/uploads/${fixed}`;
  if (fixed.startsWith('/forbasi/')) fixed = `https://forbasi.or.id${fixed}`;
  if (fixed.startsWith('forbasi/')) fixed = `https://forbasi.or.id/${fixed}`;

  fixed = fixed.replace(
    /^https:\/\/forbasi\.or\.id\/(kta_files|generated_kta|generated_kta_pb|generated_kta_pengda)\//i,
    'https://forbasi.or.id/uploads/$1/'
  );

  // Skip if already has /uploads/ in path
  if (fixed.includes('/uploads/')) return fixed;
  return fixed.replace(
    /\/forbasi\/php\/(kta_files|generated_kta|generated_kta_pb|generated_kta_pengda)\//g,
    '/forbasi/php/uploads/$1/'
  );
}

/**
 * Fetch KTA data for a FORBASI user
 * @param {number|string} identifier - user_id or username
 */
async function fetchForbasiKta(identifier) {
  if (!isForbasiConfigured()) return { total_kta: 0, kta: [] };

  const param = typeof identifier === 'number' ? `user_id=${identifier}` : `username=${encodeURIComponent(identifier)}`;
  const url = `${FORBASI_API_URL}/kta?${param}`;

  const response = await fetch(url, {
    headers: { 'X-API-Key': FORBASI_API_KEY }
  });
  const result = await response.json().catch(() => null);
  if (!result || !result.success) return { total_kta: 0, kta: [] };

  // Fix file URLs in KTA data
  const kta = (result.kta || []).map(k => ({
    ...k,
    logo_url: fixForbasiFileUrl(k.logo_url),
    kta_pdf_url: fixForbasiFileUrl(k.kta_pdf_url),
  }));

  return { user: result.user || null, total_kta: result.total_kta || 0, kta };
}

module.exports = {
  isForbasiConfigured,
  fetchPengcabFromForbasi,
  fetchPengcabDetail,
  verifyForbasiLogin,
  fetchForbasiAccounts,
  fetchForbasiMembersKta,
  fetchKejurdaKlub,
  fetchForbasiAccount,
  fetchForbasiKta,
  fixForbasiFileUrl,
  keProxyBerkasPb,
  relBerkasPb,
  fetchBerkasPb,
  updateForbasiProfile,
  changeForbasiPassword,
  resetForbasiPassword,
  mapForbasiToPengcab,
  FORBASI_API_URL,
  FORBASI_API_KEY
};
