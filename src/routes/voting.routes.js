const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const router = require('express').Router();
const prisma = require('../lib/prisma');
const upload = require('../middleware/upload.middleware');
const { authenticate } = require('../middleware/auth.middleware');
const { getEventVoters, invalidateEventVotersSafe, VOTERS_LIMIT } = require('../lib/votersFeed');
const { fetchKejurdaKlub, isForbasiConfigured } = require('../lib/forbasi');
const {
  calculateQrisFee,
  createSnapTransaction,
  cancelTransaction,
  refundTransaction,
  getTransactionStatus,
  isMidtransConfigured,
  resolvePaymentStatus,
} = require('../lib/midtrans');
const {
  applyPaidVotingPurchaseVotes,
  calculateVotingAdminFee,
  calculateVotingRevenueSplit,
  finalizeVotingPurchaseSuccess,
  sanitizeVotingGift,
  sanitizeVotingSfx,
  tierSfxVoting,
  VOTING_ADMIN_FEE_PER_VOTE,
  VOTING_MAX_ADMIN_FEE,
  tarifAdminVoting,
} = require('../lib/votingPayment');
const { ADMIN_FEE_ROLES, isAdminLikeRole, isSuperRole } = require('../lib/roles');
// Penjualan tiket masuk ke dompet & pencairan yang sama dengan vote: penyelenggara
// mencairkan satu saldo gabungan, bukan dua saldo terpisah per modul.
const {
  sumTicketOrganizerShare,
  summarizeTicketSales,
  TICKET_EARNED_STATUSES,
} = require('../lib/ticketing');
// Pemahatan bagian Developer dari jatah Pengda kini tinggal di satu tempat, agar
// saldo yang membatasi pencairan di sini dan panel rincian /api/saldo memakai
// angka yang sama persis — bukan dua hitungan mirip yang selisih pembulatan.
const { computeSharePools, carveDeveloperShare } = require('../lib/revenueShare');
const externalVotingCtrl = require('../controllers/externalVoting.controller');
const { jadwalEfektifKategori, alasanJadwalKategoriDitolak, periodeVotingArena } = require('../lib/jadwalKategoriVoting');

const optionalAuthenticate = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return next();
  return authenticate(req, res, next);
};

// SUPERADMIN/DEVELOPER manage every organizer's vote just like ADMIN does (but only
// here, in the voting module — they have no access to the rest of the admin panel).
const isAdminRole = (role) => isAdminLikeRole(role);

const canManageVoting = (req, res, next) => {
  if (isAdminLikeRole(req.user?.role) || req.user?.role === 'PENYELENGGARA') return next();
  return res.status(403).json({ error: 'Akses ditolak' });
};

const toId = (value) => {
  const id = Number.parseInt(value, 10);
  return Number.isFinite(id) ? id : null;
};

const deleteUploadedFile = (filePath) => {
  if (!filePath?.startsWith('/uploads/')) return;
  const absolutePath = path.join(__dirname, '..', '..', filePath.replace(/^\/+/, ''));
  if (fs.existsSync(absolutePath)) fs.unlinkSync(absolutePath);
};

const validateVotingPoster = (file) => {
  if (!file) return null;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
    return 'Poster harus berupa JPG, PNG, atau WEBP';
  }
  if (file.size > 5 * 1024 * 1024) {
    return 'Ukuran poster maksimal 5 MB';
  }
  return null;
};

const toPositiveInteger = (value) => {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 ? number : null;
};

const decimalToNumber = (value) => (value === null || value === undefined ? 0 : Number(value));
const clampPercent = (value, max = 100) => Math.min(Math.max(Number(value) || 0, 0), max);

// Bagian Developer dipahat dari jatah Pengda. Rumusnya dipusatkan di
// lib/revenueShare supaya panel saldo, pool pencairan, dan baris di sini tidak
// bisa lagi berbeda gara-gara salah satu salinannya lupa ikut diperbarui.
const splitPengdaDeveloper = carveDeveloperShare;

const normalizeVotingConfig = (config) => {
  if (!config) return config;
  return {
    ...config,
    pricePerVote: decimalToNumber(config.pricePerVote),
    organizerSharePercent: decimalToNumber(config.organizerSharePercent),
    pengdaSharePercent: decimalToNumber(config.pengdaSharePercent),
    developerSharePercent: decimalToNumber(config.developerSharePercent),
  };
};

const includeConfig = {
  categories: {
    orderBy: { order: 'asc' },
    include: {
      nominees: { orderBy: { voteCount: 'desc' } },
      _count: { select: { nominees: true, votes: true } },
    },
  },
};

// Status voting menentukan urutan daftar event publik: 0 = sedang buka,
// 1 = belum mulai, 2 = sudah selesai. Event tanpa tanggal dianggap buka karena
// memang tidak punya batas waktu.
const VOTING_ORDER_OPEN = 0;
const VOTING_ORDER_UPCOMING = 1;
const VOTING_ORDER_CLOSED = 2;

const toTimestamp = (value) => {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
};

const votingSortKey = (event) => {
  const now = Date.now();
  // Periode keseluruhan: kategori berjadwal sendiri bisa buka lebih lama dari arena.
  const periode = periodeVotingArena(event.votingConfig, event.votingConfig?.categories || []);
  const startDate = toTimestamp(periode.startDate);
  const endDate = toTimestamp(periode.endDate);
  const fallback = toTimestamp(event.tanggalMulai);

  if (startDate && startDate > now) {
    // Yang paling dekat waktunya mulai tampil lebih dulu.
    return { group: VOTING_ORDER_UPCOMING, sortValue: startDate, direction: 1 };
  }
  if (endDate && endDate < now) {
    // Di antara yang sudah selesai, yang baru saja tutup tampil lebih dulu.
    return { group: VOTING_ORDER_CLOSED, sortValue: endDate, direction: -1 };
  }
  // Vote terbaru di depan; pakai tanggal event bila config tidak punya tanggal.
  return { group: VOTING_ORDER_OPEN, sortValue: startDate ?? fallback ?? 0, direction: -1 };
};

const compareVotingOrder = (a, b) => {
  if (a.group !== b.group) return a.group - b.group;
  if (a.sortValue !== b.sortValue) return (a.sortValue - b.sortValue) * a.direction;
  return b.id - a.id;
};

const normalizeEvent = (event) => {
  if (!event) return event;
  return {
    ...event,
    votingConfig: normalizeVotingConfig(event.votingConfig),
  };
};

const getClientIp = (req) =>
  req.headers['x-forwarded-for']?.toString().split(',')[0] ||
  req.socket.remoteAddress ||
  '';

const verifyEventOwnership = async (req, eventId) => {
  if (isAdminRole(req.user?.role)) return true;
  const event = await prisma.rekomendasiEvent.findUnique({
    where: { id: eventId },
    select: { userId: true },
  });
  return event?.userId === req.user?.id;
};

const getEventIdForCategory = async (categoryId) => {
  const category = await prisma.votingCategory.findUnique({
    where: { id: categoryId },
    select: { config: { select: { rekomendasiEventId: true } } },
  });
  return category?.config?.rekomendasiEventId || null;
};

const getEventIdForNominee = async (nomineeId) => {
  const nominee = await prisma.votingNominee.findUnique({
    where: { id: nomineeId },
    select: {
      category: { select: { config: { select: { rekomendasiEventId: true } } } },
    },
  });
  return nominee?.category?.config?.rekomendasiEventId || null;
};

const generatePurchaseCode = () => {
  const random = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `VOT-${random.slice(0, 8)}-${random.slice(8)}`;
};

const QRIS_MAX_TRANSACTION = 10000000;
const REFRESHABLE_PURCHASE_STATUSES = ['PENDING', 'CANCELLED', 'EXPIRED'];
// Short checkout window so an abandoned QRIS expires quickly instead of lingering
// PENDING until voting closes. Buyers who reopen simply get a fresh QRIS.
const CHECKOUT_EXPIRY_SECONDS = (Number(process.env.VOTING_CHECKOUT_EXPIRY_MINUTES) || 15) * 60;

const normalizePurchaseCode = (value) => {
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase().replace(/[\s\u200B-\u200D\uFEFF]+/g, '');
};

const getPurchaseLookupWhere = (code) => ({
  OR: [{ purchaseCode: code }, { midtransOrderId: code }],
});

const getPaymentMessage = (status) => {
  if (status === 'PENDING') return 'Pembayaran belum dikonfirmasi. Tunggu beberapa saat lalu coba lagi.';
  if (status === 'EXPIRED') return 'Pembayaran kedaluwarsa. Silakan buat pesanan baru.';
  if (status === 'CANCELLED') return 'Pembayaran dibatalkan. Silakan buat pesanan baru.';
  return 'Kode pembelian tidak valid atau belum dibayar';
};

const validatePaidVotingTarget = async (eventId, categoryId, nomineeId) => {
  const parsedCategoryId = toId(categoryId);
  const parsedNomineeId = toId(nomineeId);
  if (!parsedCategoryId || !parsedNomineeId) {
    throw new Error('Nominee wajib dipilih sebelum membeli vote');
  }

  const category = await prisma.votingCategory.findUnique({
    where: { id: parsedCategoryId },
    include: { config: true },
  });

  if (
    !category ||
    category.config.rekomendasiEventId !== eventId ||
    !category.isActive ||
    !category.config.enabled ||
    !category.config.isPaid ||
    category.config.approvalStatus !== 'APPROVED'
  ) {
    throw new Error('Kategori voting tidak tersedia');
  }

  const alasanJadwal = alasanJadwalKategoriDitolak(category, category.config);
  if (alasanJadwal) throw new Error(alasanJadwal);

  const nominee = await prisma.votingNominee.findFirst({
    where: { id: parsedNomineeId, categoryId: parsedCategoryId, isActive: true },
  });
  if (!nominee) throw new Error('Nominee tidak ditemukan dalam kategori ini');

  // Batas QRIS ikut jadwal kategori, bukan hanya arena: kategori SD yang
  // tutup lebih dulu tidak boleh menyisakan QRIS yang masih bisa dibayar.
  const { endDate: tutupEfektif } = jadwalEfektifKategori(category, category.config);
  return { category, nominee, tutupEfektif };
};

const refreshVotingPurchasePaymentStatus = async (purchaseId) => {
  const purchase = await prisma.votingPurchase.findUnique({ where: { id: purchaseId } });
  if (!purchase?.midtransOrderId || !REFRESHABLE_PURCHASE_STATUSES.includes(purchase.status)) return purchase;

  const txStatus = await getTransactionStatus(purchase.midtransOrderId);
  const paymentResult = resolvePaymentStatus(txStatus.transaction_status, txStatus.fraud_status);

  if (paymentResult === 'success') {
    // Counts votes only if it settles while voting is open; if voting already
    // closed, the transaction fails (refund + cancel).
    await finalizeVotingPurchaseSuccess(prisma, purchase.id, {
      paymentType: txStatus.payment_type || null,
      refund: (orderId) => refundTransaction(orderId, {
        reason: 'Voting sudah ditutup sebelum pembayaran selesai',
      }),
    });
    return prisma.votingPurchase.findUnique({ where: { id: purchase.id } });
  }

  if (paymentResult === 'failed' || paymentResult === 'expired') {
    return prisma.votingPurchase.update({
      where: { id: purchase.id },
      data: {
        status: paymentResult === 'expired' ? 'EXPIRED' : 'CANCELLED',
        paymentType: txStatus.payment_type || null,
      },
    });
  }

  return purchase;
};

// Public: list approved events with active voting.
router.get('/events', async (req, res) => {
  try {
    const { search = '', page = '1', limit = '12' } = req.query;
    const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 12));
    const skip = (pageNum - 1) * limitNum;

    // Voting yang periodenya sudah lewat tidak lagi ditampilkan di daftar publik:
    // kartunya tidak bisa diapa-apakan lagi dan hanya menumpuk halaman. Detail
    // event tetap bisa dibuka lewat tautan langsung (GET /events/:eventId).
    // Arena yang sudah tutup tetap tampil selama masih ada kategori berjadwal
    // sendiri yang belum tutup.
    const sekarang = new Date();
    const where = {
      NOT: { status: 'DITOLAK' },
      votingConfig: {
        is: {
          enabled: true,
          approvalStatus: 'APPROVED',
          OR: [
            { endDate: null },
            { endDate: { gte: sekarang } },
            { categories: { some: { isActive: true, ikutiJadwalArena: false, endDate: { gte: sekarang } } } },
          ],
        },
      },
    };

    if (search) {
      where.OR = [
        { namaEvent: { contains: search } },
        { lokasi: { contains: search } },
        { penyelenggara: { contains: search } },
        { jenisEvent: { contains: search } },
      ];
    }

    // Urutan halaman ditentukan status voting (buka -> segera -> selesai), bukan
    // tanggal mentah, supaya vote yang masih bisa diikuti selalu ada di halaman
    // awal dan vote yang sudah tutup mengendap di halaman akhir. Prisma tidak bisa
    // mengurutkan status turunan seperti ini, jadi kandidat diambil ringan dulu
    // (id + tanggal saja), diurutkan di sini, baru halaman terpilih diambil lengkap
    // beserta relasinya.
    const candidates = await prisma.rekomendasiEvent.findMany({
      where,
      select: {
        id: true,
        tanggalMulai: true,
        votingConfig: {
          select: {
            startDate: true,
            endDate: true,
            categories: {
              where: { isActive: true, ikutiJadwalArena: false },
              select: { isActive: true, ikutiJadwalArena: true, startDate: true, endDate: true },
            },
          },
        },
      },
    });

    const total = candidates.length;
    const pageIds = candidates
      .map((event) => ({ id: event.id, ...votingSortKey(event) }))
      .sort(compareVotingOrder)
      .slice(skip, skip + limitNum)
      .map((event) => event.id);

    const events = pageIds.length
      ? await prisma.rekomendasiEvent.findMany({
        where: { id: { in: pageIds } },
        include: {
          votingConfig: {
            include: {
              categories: {
                where: { isActive: true },
                orderBy: { order: 'asc' },
                include: { _count: { select: { nominees: true, votes: true } } },
              },
            },
          },
        },
      })
      : [];

    const eventById = new Map(events.map((event) => [event.id, event]));

    res.json({
      data: pageIds.map((id) => eventById.get(id)).filter(Boolean).map(normalizeEvent),
      total,
      page: pageNum,
      totalPages: Math.ceil(total / limitNum) || 1,
    });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat event voting', detail: error.message });
  }
});

router.get('/events/:eventId', async (req, res) => {
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });

    const event = await prisma.rekomendasiEvent.findFirst({
      where: {
        id: eventId,
        NOT: { status: 'DITOLAK' },
        votingConfig: { is: { enabled: true, approvalStatus: 'APPROVED' } },
      },
      include: {
        votingConfig: {
          include: {
            categories: {
              where: { isActive: true },
              orderBy: { order: 'asc' },
              include: { nominees: { where: { isActive: true }, orderBy: { voteCount: 'desc' } } },
            },
          },
        },
      },
    });

    if (!event) return res.status(404).json({ error: 'Event voting tidak ditemukan' });
    res.json(normalizeEvent(event));
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat detail voting', detail: error.message });
  }
});

// Cari event voting publik yang aktif; dipakai endpoint voter feed di bawah.
const findPublicVotingEvent = (eventId) =>
  prisma.rekomendasiEvent.findFirst({
    where: {
      id: eventId,
      NOT: { status: 'DITOLAK' },
      votingConfig: { is: { enabled: true, approvalStatus: 'APPROVED' } },
    },
    include: { votingConfig: { select: { isPaid: true } } },
  });

// Public: semua voter sebuah event beserta pesan dukungannya, urut dari yang
// paling baru. Dipakai ticker berjalan & popup daftar voter di halaman voting.
// Hasilnya di-cache pendek di votersFeed agar tidak membebani DB yang sedang
// melayani vote yang berlangsung.
router.get('/events/:eventId/voters', async (req, res) => {
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });

    const event = await findPublicVotingEvent(eventId);
    if (!event) return res.status(404).json({ error: 'Event voting tidak ditemukan' });

    const { voters, total } = await getEventVoters(eventId, Boolean(event.votingConfig?.isPaid));
    res.json({ voters: voters.slice(0, VOTERS_LIMIT), total, limit: VOTERS_LIMIT });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat daftar voter', detail: error.message });
  }
});

// Public: 3 voter dengan vote terbanyak.
// Dipertahankan untuk bundle frontend lama yang sudah ter-deploy; sekarang
// dilayani dari agregasi yang sama dengan /voters.
router.get('/events/:eventId/top-voter', async (req, res) => {
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });

    const event = await findPublicVotingEvent(eventId);
    if (!event) return res.status(404).json({ error: 'Event voting tidak ditemukan' });

    const { voters } = await getEventVoters(eventId, Boolean(event.votingConfig?.isPaid));
    const topVoters = [...voters]
      .sort((a, b) => b.voteCount - a.voteCount)
      .slice(0, 3)
      .map(({ name, message, voteCount, details }) => ({ name, message, voteCount, details }));

    res.json({ topVoters, topVoter: topVoters[0] || null });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat voter terbanyak', detail: error.message });
  }
});

/* Papan pendukung: 10 besar pendukung se-arena, diakumulasi PER NAMA, plus
 * riwayat vote masuk beserta pesannya. Disalin dari Simpaskor
 * (GET /events/:eventId/papan-pendukung).
 *
 * Hanya vote BERBAYAR: nama vote gratis diisi bebas tanpa biaya, dan papan
 * yang bisa dinaiki gratis tidak mengukur apa-apa.
 *
 * Setelan panitia ditegakkan DI SINI, bukan hanya di tampilan: endpoint ini
 * publik, jadi panel yang dimatikan juga berarti datanya tidak dikirim.
 *
 * Nama disatukan longgar (spasi dirapikan, huruf besar-kecil diabaikan) supaya
 * "Budi", "budi", dan "Budi " terhitung satu orang. */
const PAPAN_TTL_MS = 30_000;
const papanSinggahan = new Map();
const rapikanNama = (nama) => String(nama || '').replace(/\s+/g, ' ').trim();

router.get('/events/:eventId/papan-pendukung', async (req, res) => {
  const kosong = { papan: [], riwayat: [], total: { pendukung: 0, votes: 0 }, tampilkan: { papan: false, riwayat: false } };
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.json(kosong);

    const setelan = await prisma.eventVotingConfig.findFirst({
      where: { rekomendasiEventId: eventId, enabled: true, approvalStatus: 'APPROVED' },
      select: { tampilkanPapanPendukung: true, tampilkanRiwayatPendukung: true },
    });
    if (!setelan || (!setelan.tampilkanPapanPendukung && !setelan.tampilkanRiwayatPendukung)) return res.json(kosong);

    const batasPapan = Math.min(50, Math.max(3, Number(req.query.batasPapan) || 10));
    const batasRiwayat = Math.min(100, Math.max(5, Number(req.query.batasRiwayat) || 40));
    // Setelan ikut kunci: mematikan panel harus berlaku tanpa menunggu TTL.
    const kunci = `${eventId}:${batasPapan}:${batasRiwayat}:${setelan.tampilkanPapanPendukung}:${setelan.tampilkanRiwayatPendukung}`;
    const tersimpan = papanSinggahan.get(kunci);
    if (tersimpan && tersimpan.kedaluwarsa > Date.now()) return res.json(tersimpan.isi);

    const tampilkan = { papan: setelan.tampilkanPapanPendukung, riwayat: setelan.tampilkanRiwayatPendukung };
    const whereLunas = { rekomendasiEventId: eventId, status: 'PAID' };

    let papan = [];
    const total = { pendukung: 0, votes: 0 };
    if (tampilkan.papan) {
      const kelompok = await prisma.votingPurchase.groupBy({
        by: ['buyerName'],
        where: whereLunas,
        _sum: { voteCount: true },
        _count: true,
        _max: { paidAt: true },
      });
      const perNama = new Map();
      for (const k of kelompok) {
        const nama = rapikanNama(k.buyerName);
        if (!nama) continue;
        const kunciNama = nama.toLowerCase();
        const ada = perNama.get(kunciNama) || { nama, votes: 0, transaksi: 0, terakhir: 0 };
        ada.votes += k._sum.voteCount || 0;
        ada.transaksi += k._count || 0;
        // Ejaan dari transaksi terbaru yang dipakai sebagai nama tampil.
        const t = k._max.paidAt ? k._max.paidAt.getTime() : 0;
        if (t >= ada.terakhir) { ada.nama = nama; ada.terakhir = t; }
        perNama.set(kunciNama, ada);
      }
      const semua = [...perNama.values()];
      total.pendukung = semua.length;
      total.votes = semua.reduce((n, b) => n + b.votes, 0);
      papan = semua
        .sort((a, b) => b.votes - a.votes || a.nama.localeCompare(b.nama, 'id'))
        .slice(0, batasPapan)
        .map((b, i) => ({ peringkat: i + 1, nama: b.nama, votes: b.votes, transaksi: b.transaksi }));
    }

    let riwayat = [];
    if (tampilkan.riwayat) {
      const baris = await prisma.votingPurchase.findMany({
        where: whereLunas,
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
        take: batasRiwayat,
        select: { id: true, buyerName: true, supportMessage: true, voteCount: true, paidAt: true, createdAt: true, nomineeId: true },
      });
      const idNominee = [...new Set(baris.map((b) => b.nomineeId).filter(Boolean))];
      const namaNominee = new Map((idNominee.length
        ? await prisma.votingNominee.findMany({ where: { id: { in: idNominee } }, select: { id: true, nomineeName: true } })
        : []).map((n) => [n.id, n.nomineeName]));
      riwayat = baris.map((b) => ({
        id: `VP-${b.id}`,
        nama: rapikanNama(b.buyerName) || 'Pendukung',
        pesan: b.supportMessage || null,
        votes: b.voteCount,
        nomineeName: namaNominee.get(b.nomineeId) || null,
        ts: (b.paidAt || b.createdAt).getTime(),
      }));
    }

    const isi = { papan, riwayat, total, tampilkan };
    papanSinggahan.set(kunci, { kedaluwarsa: Date.now() + PAPAN_TTL_MS, isi });
    if (papanSinggahan.size > 500) {
      for (const [k, v] of papanSinggahan) if (v.kedaluwarsa <= Date.now()) papanSinggahan.delete(k);
    }
    res.json(isi);
  } catch (error) {
    // Panel pelengkap — kegagalannya tidak boleh mengganggu arena.
    console.error('Gagal memuat papan pendukung:', error.message);
    res.json(kosong);
  }
});

/* Feed popup booster (live alert), mengikuti Simpaskor: tiap pengunjung arena
 * menanyakannya ~3 detik sekali dengan `since=<serverTs terakhir>`.
 *
 * Bedanya dengan Simpaskor: sumbernya tabel pembelian, bukan ring buffer di
 * memori. Pembayaran di sini bisa dilunasi tiga jalur (webhook, cek status
 * dari peramban pembeli, skrip rekonsiliasi), dan hanya tabelnya yang
 * dilihat ketiganya. Agar polling itu tidak memukul DB per pengunjung, hasil
 * 60 detik terakhir per event di-cache 2 detik dan disaring `since` di Node.
 *
 * `paidAt` ditulis sesaat SEBELUM transaksinya ter-commit, jadi pembelian bisa
 * baru terlihat dengan `paidAt` sedikit lebih tua dari `since` milik peminta.
 * Karena itu jendelanya dimundurkan LIVE_PURCHASE_GRACE_MS; pengulangan yang
 * ikut terbawa disaring frontend lewat id. */
const LIVE_PURCHASE_WINDOW_MS = 60_000;
const LIVE_PURCHASE_GRACE_MS = 15_000;
const LIVE_PURCHASE_CACHE_MS = 2_000;
const livePurchaseCache = new Map();

const loadLivePurchases = async (eventId) => {
  const cached = livePurchaseCache.get(eventId);
  if (cached && cached.expires > Date.now()) return cached.entries;

  const purchases = await prisma.votingPurchase.findMany({
    where: {
      rekomendasiEventId: eventId,
      status: 'PAID',
      paidAt: { gte: new Date(Date.now() - LIVE_PURCHASE_WINDOW_MS) },
      event: { votingConfig: { is: { enabled: true, approvalStatus: 'APPROVED' } } },
    },
    orderBy: { paidAt: 'asc' },
    take: 60,
    select: {
      id: true, buyerName: true, supportMessage: true, voteCount: true,
      giftType: true, sfxKey: true, nomineeId: true, paidAt: true,
    },
  });
  const nomineeIds = [...new Set(purchases.map((p) => p.nomineeId).filter(Boolean))];
  const nominees = nomineeIds.length
    ? await prisma.votingNominee.findMany({ where: { id: { in: nomineeIds } }, select: { id: true, nomineeName: true } })
    : [];
  const nomineeName = new Map(nominees.map((n) => [n.id, n.nomineeName]));

  const entries = purchases.map((p) => ({
    id: `VP-${p.id}`,
    buyerName: p.buyerName,
    buyerMessage: p.supportMessage,
    voteCount: p.voteCount,
    giftType: p.giftType,
    sfxKey: p.sfxKey,
    nomineeId: p.nomineeId,
    nomineeName: nomineeName.get(p.nomineeId) || null,
    ts: p.paidAt.getTime(),
  }));

  livePurchaseCache.set(eventId, { expires: Date.now() + LIVE_PURCHASE_CACHE_MS, entries });
  if (livePurchaseCache.size > 200) {
    const now = Date.now();
    for (const [key, value] of livePurchaseCache) if (value.expires <= now) livePurchaseCache.delete(key);
  }
  return entries;
};

router.get('/events/:eventId/live-purchases', async (req, res) => {
  const serverTs = Date.now();
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });

    const since = Number(req.query.since) || 0;
    // Tanpa `since` (polling pertama) tetap dikirim isi jendela grace, supaya
    // frontend bisa menandainya "sudah terlihat" tanpa memutarnya.
    const from = (since > 0 ? since : serverTs) - LIVE_PURCHASE_GRACE_MS;
    const entries = (await loadLivePurchases(eventId)).filter((entry) => entry.ts > from);
    res.json({ entries, serverTs });
  } catch (error) {
    // Popup hanyalah hiasan; kegagalannya tidak boleh tampil sebagai error.
    console.error('Gagal memuat live purchase voting:', error.message);
    res.json({ entries: [], serverTs });
  }
});

/* Jumlah penonton arena, mengikuti Simpaskor (/visitors/penonton): tiap tab
 * yang membuka arena mengirim denyut berkala dengan id sesi acak, dan
 * balasannya jumlah sesi yang masih berdenyut. Di memori saja — cukup untuk
 * satu proses; di pm2 cluster tiap worker menghitung tab yang kebetulan
 * dilayaninya, jadi angkanya bisa lebih kecil dari sebenarnya. */
const PENONTON_TTL_MS = 45_000;
const PENONTON_MAKS_SESI = 20_000;
const penontonArena = new Map(); // eventId -> Map(sessionId -> lastSeen)

const hitungPenonton = (eventId) => {
  const sesi = penontonArena.get(eventId);
  if (!sesi) return 0;
  const batas = Date.now() - PENONTON_TTL_MS;
  for (const [id, lastSeen] of sesi) if (lastSeen < batas) sesi.delete(id);
  if (!sesi.size) penontonArena.delete(eventId);
  return sesi.size;
};

router.post('/events/:eventId/penonton', (req, res) => {
  const eventId = toId(req.params.eventId);
  const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.slice(0, 64) : '';
  if (!eventId || !sessionId) return res.status(400).json({ error: 'Event dan sesi wajib diisi' });

  let sesi = penontonArena.get(eventId);
  if (!sesi) {
    // Kunci event datang dari pengunjung; batasi supaya peta tidak membengkak.
    if (penontonArena.size > 2_000) penontonArena.clear();
    sesi = new Map();
    penontonArena.set(eventId, sesi);
  }
  if (req.body?.pergi) sesi.delete(sessionId);
  else if (sesi.size < PENONTON_MAKS_SESI || sesi.has(sessionId)) sesi.set(sessionId, Date.now());

  res.json({ count: hitungPenonton(eventId) });
});

router.post('/vote', optionalAuthenticate, async (req, res) => {
  try {
    const categoryId = toId(req.body.categoryId);
    const nomineeId = toId(req.body.nomineeId);
    const voterEmail = req.body.voterEmail || req.user?.email || null;
    const voterName = req.body.voterName || req.user?.name || null;

    if (!categoryId || !nomineeId) {
      return res.status(400).json({ error: 'Kategori dan nominee wajib dipilih' });
    }

    const category = await prisma.votingCategory.findUnique({
      where: { id: categoryId },
      include: { config: true },
    });

    if (
      !category ||
      !category.isActive ||
      !category.config.enabled ||
      category.config.approvalStatus !== 'APPROVED'
    ) {
      return res.status(404).json({ error: 'Kategori voting tidak tersedia' });
    }

    const alasanJadwal = alasanJadwalKategoriDitolak(category, category.config);
    if (alasanJadwal) return res.status(400).json({ error: alasanJadwal });
    if (category.config.isPaid) {
      return res.status(400).json({ error: 'Voting berbayar belum diaktifkan di aplikasi ini' });
    }

    const nominee = await prisma.votingNominee.findFirst({ where: { id: nomineeId, categoryId, isActive: true } });
    if (!nominee) return res.status(404).json({ error: 'Nominee tidak ditemukan' });

    /* Batas vote per orang. NOL = TANPA BATAS, bukan "tidak boleh memilih".
       Identitasnya email (dari akun atau isian); pemilih tanpa identitas tidak
       bisa dihitung, sama seperti di Simpaskor. */
    const batasVote = category.maxVotesPerVoter > 0 ? category.maxVotesPerVoter : null;
    if (batasVote !== null && voterEmail) {
      const sudahVote = await prisma.votingVote.count({ where: { categoryId, voterEmail } });
      if (sudahVote >= batasVote) {
        return res.status(400).json({ error: `Anda sudah mencapai batas maksimal ${batasVote} vote untuk kategori ini` });
      }
    }

    const vote = await prisma.$transaction(async (tx) => {
      const created = await tx.votingVote.create({
        data: {
          categoryId,
          nomineeId,
          voterName,
          voterEmail,
          voterIp: getClientIp(req),
        },
      });
      await tx.votingNominee.update({
        where: { id: nomineeId },
        data: { voteCount: { increment: 1 } },
      });
      return created;
    });

    // Ticker voter harus langsung menampilkan vote ini. Aman dipanggil di sini:
    // vote sudah ter-commit, dan invalidasi cache tidak pernah melempar error.
    invalidateEventVotersSafe(category.config.rekomendasiEventId);

    res.status(201).json({ message: 'Vote berhasil', vote });
  } catch (error) {
    res.status(500).json({ error: 'Gagal melakukan vote', detail: error.message });
  }
});

router.post('/purchase', optionalAuthenticate, async (req, res) => {
  try {
    const eventId = toId(req.body.eventId);
    const voteCount = Number(req.body.voteCount);
    const { categoryId, nomineeId, buyerName, buyerEmail, buyerPhone, supportMessage, giftType, sfxKey } = req.body;
    const normalizedBuyerName = String(buyerName || '').trim();
    const normalizedBuyerPhone = String(buyerPhone || '').trim();
    const normalizedSupportMessage = String(supportMessage || '').trim().slice(0, 200) || null;
    const providedBuyerEmail = String(buyerEmail || req.user?.email || '').trim().toLowerCase();

    /* Nomor telepon tidak lagi diminta: membeli vote tidak menuntut nomor
       pribadi, dan kolomnya sudah dilepas dari formulir. Yang dikirim tetap
       disimpan kalau ada — pesanan lama dan panel rekap masih memakainya. */
    if (!eventId || !normalizedBuyerName) {
      return res.status(400).json({ error: 'Event dan nama pembeli wajib diisi' });
    }

    if (!Number.isInteger(voteCount) || voteCount < 1) {
      return res.status(400).json({ error: 'Jumlah vote harus minimal 1' });
    }

    /* Mulai 5 vote memilih efek suara wajib, seperti di Simpaskor. Form sudah
       menahannya, tapi aturan yang hanya hidup di peramban bukan aturan: tab
       lama yang bundle-nya belum diperbarui masih bisa membeli tanpa suara.
       Ditolak sebelum pesanan dan token Snap dibuat. */
    const normalizedSfxKey = sanitizeVotingSfx(sfxKey, voteCount);
    const tierSfx = tierSfxVoting(voteCount);
    if (tierSfx !== null && !normalizedSfxKey) {
      return res.status(400).json({
        error: `Pembelian ${voteCount} vote wajib memilih satu efek suara tier ${tierSfx}. Muat ulang halaman bila pilihan suaranya tidak tampil.`,
      });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (providedBuyerEmail && !emailRegex.test(providedBuyerEmail)) {
      return res.status(400).json({ error: 'Format email tidak valid' });
    }

    const event = await prisma.rekomendasiEvent.findUnique({
      where: { id: eventId },
      include: { votingConfig: true },
    });
    const config = event?.votingConfig;
    if (
      !event ||
      event.status !== 'DISETUJUI' ||
      !config ||
      !config.enabled ||
      !config.isPaid ||
      config.approvalStatus !== 'APPROVED'
    ) {
      return res.status(400).json({ error: 'Voting berbayar tidak tersedia untuk event ini' });
    }

    let votingTarget;
    try {
      votingTarget = await validatePaidVotingTarget(eventId, categoryId, nomineeId);
    } catch (targetError) {
      return res.status(400).json({ error: targetError.message || 'Nominee voting tidak valid' });
    }

    const pricePerVote = decimalToNumber(config.pricePerVote);
    const totalAmount = pricePerVote * voteCount;
    /* Tarif dibekukan ke baris pembelian di bawah, jadi mengubahnya nanti
       tidak menyentuh transaksi yang sudah berjalan. */
    const tarifAdmin = tarifAdminVoting(config);
    const adminFee = calculateVotingAdminFee(totalAmount, voteCount, tarifAdmin);
    const { grossAmount: paymentAmount, fee: qrisFeeEstimate } = calculateQrisFee(totalAmount + adminFee);
    const revenueSplit = calculateVotingRevenueSplit(
      totalAmount,
      config.organizerSharePercent,
      config.pengdaSharePercent
    );

    if (paymentAmount > QRIS_MAX_TRANSACTION) {
      const affordableVotes = pricePerVote > 0
        ? Math.max(1, Math.floor((QRIS_MAX_TRANSACTION * 0.99 - calculateVotingAdminFee(QRIS_MAX_TRANSACTION, voteCount, tarifAdmin)) / pricePerVote))
        : 1;
      return res.status(400).json({
        error: `Total harga vote, biaya admin, dan biaya QRIS tidak boleh melebihi Rp ${QRIS_MAX_TRANSACTION.toLocaleString('id-ID')} per transaksi.`,
        maxVoteCount: affordableVotes,
        maxPaymentAmount: QRIS_MAX_TRANSACTION,
      });
    }

    if (totalAmount > 0 && !isMidtransConfigured()) {
      return res.status(503).json({ error: 'Payment gateway belum dikonfigurasi' });
    }

    const purchaseCode = generatePurchaseCode();
    const resolvedBuyerEmail = providedBuyerEmail || `${purchaseCode.toLowerCase()}@vote.forbasi.local`;
    const voterIp = getClientIp(req);

    const purchase = await prisma.$transaction(async (tx) => {
      const created = await tx.votingPurchase.create({
        data: {
          rekomendasiEventId: eventId,
          buyerName: normalizedBuyerName,
          buyerEmail: resolvedBuyerEmail,
          /* Kosong disimpan sebagai null, bukan string kosong: kolomnya
             nullable, dan "" menyamarkan ketiadaan nomor sebagai nomor
             kosong. Yang dikirim ke Midtrans tetap string, karena di sana
             null bukan nilai yang diharapkan. */
          buyerPhone: normalizedBuyerPhone || null,
          supportMessage: normalizedSupportMessage,
          giftType: sanitizeVotingGift(giftType, voteCount),
          sfxKey: normalizedSfxKey,
          categoryId: votingTarget.category.id,
          nomineeId: votingTarget.nominee.id,
          voteCount,
          totalAmount,
          adminFee,
          ...revenueSplit,
          purchaseCode,
          status: totalAmount === 0 ? 'PAID' : 'PENDING',
          paidAt: totalAmount === 0 ? new Date() : null,
        },
      });

      if (totalAmount === 0) {
        await applyPaidVotingPurchaseVotes(tx, created.id, voterIp);
      }

      return tx.votingPurchase.findUnique({ where: { id: created.id } });
    });

    let snapToken = null;
    let redirectUrl = null;
    let midtransOrderId = null;
    let grossAmount = decimalToNumber(purchase.grossAmount);
    let qrisFee = decimalToNumber(purchase.qrisFee);

    if (totalAmount > 0) {
      midtransOrderId = purchaseCode;
      // Keep the checkout short-lived (so abandoned QRIS expires fast) but never
      // let it outlive the voting close time (a QRIS must not be payable after
      // voting ends).
      const votingEndDate = votingTarget.tutupEfektif ? new Date(votingTarget.tutupEfektif) : null;
      const secondsUntilClose = votingEndDate
        ? Math.floor((votingEndDate.getTime() - Date.now()) / 1000)
        : null;
      const expiryDurationSeconds = secondsUntilClose != null
        ? Math.min(CHECKOUT_EXPIRY_SECONDS, secondsUntilClose)
        : CHECKOUT_EXPIRY_SECONDS;
      const snapResult = await createSnapTransaction({
        orderId: midtransOrderId,
        grossAmount: totalAmount,
        customerName: normalizedBuyerName,
        customerEmail: resolvedBuyerEmail,
        customerPhone: normalizedBuyerPhone,
        adminFee,
        itemDetails: [
          {
            id: `VOTE-${eventId}`,
            price: pricePerVote,
            quantity: voteCount,
            name: 'Paket Vote',
          },
        ],
        expiryDurationSeconds,
      });
      snapToken = snapResult.token;
      redirectUrl = snapResult.redirectUrl;
      grossAmount = snapResult.grossAmount;
      qrisFee = snapResult.qrisFee;

      await prisma.votingPurchase.update({
        where: { id: purchase.id },
        data: { midtransOrderId, snapToken, qrisFee, grossAmount },
      });
    }

    res.status(201).json({
      message: totalAmount === 0 ? 'Vote berhasil masuk' : 'Pesanan vote berhasil dibuat',
      purchase: {
        ...purchase,
        totalAmount: decimalToNumber(purchase.totalAmount),
        adminFee,
        qrisFee: qrisFee || qrisFeeEstimate,
        grossAmount,
        paymentAmount: grossAmount || paymentAmount,
        snapToken,
        redirectUrl,
        midtransOrderId,
        nomineeName: votingTarget.nominee.nomineeName,
      },
    });
  } catch (error) {
    res.status(500).json({ error: 'Gagal membuat pesanan vote', detail: error.message });
  }
});

router.post('/payment-status', optionalAuthenticate, async (req, res) => {
  try {
    const purchaseCode = normalizePurchaseCode(req.body.purchaseCode || req.body.orderId);
    if (!purchaseCode) return res.status(400).json({ error: 'Kode pembelian wajib diisi' });

    let purchase = await prisma.votingPurchase.findFirst({
      where: getPurchaseLookupWhere(purchaseCode),
      include: {
        event: { select: { id: true, namaEvent: true } },
      },
    });
    if (!purchase) return res.status(404).json({ error: 'Kode pembelian tidak valid' });

    if (purchase.midtransOrderId && REFRESHABLE_PURCHASE_STATUSES.includes(purchase.status)) {
      try {
        const refreshed = await refreshVotingPurchasePaymentStatus(purchase.id);
        if (refreshed) {
          purchase = await prisma.votingPurchase.findUnique({
            where: { id: purchase.id },
            include: { event: { select: { id: true, namaEvent: true } } },
          });
        }
      } catch (midtransError) {
        console.error('Gagal refresh status Midtrans voting:', midtransError);
      }
    }

    res.json({
      purchaseCode: purchase.purchaseCode,
      midtransOrderId: purchase.midtransOrderId,
      eventId: purchase.rekomendasiEventId,
      eventTitle: purchase.event?.namaEvent,
      status: purchase.status,
      voteCount: purchase.voteCount,
      usedVotes: purchase.usedVotes,
      remainingVotes: Math.max(0, purchase.voteCount - purchase.usedVotes),
      totalAmount: decimalToNumber(purchase.totalAmount),
      adminFee: decimalToNumber(purchase.adminFee),
      qrisFee: decimalToNumber(purchase.qrisFee),
      grossAmount: decimalToNumber(purchase.grossAmount),
      message: purchase.status === 'PAID' ? 'Pembayaran berhasil' : getPaymentMessage(purchase.status),
    });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memeriksa status pembayaran', detail: error.message });
  }
});

// Cancel an abandoned checkout so it does not linger as PENDING.
// Refreshes from Midtrans first, so a payment the buyer actually completed is
// honored (PAID) instead of being wrongly cancelled.
router.post('/cancel-purchase', optionalAuthenticate, async (req, res) => {
  try {
    const purchaseCode = normalizePurchaseCode(req.body.purchaseCode || req.body.orderId);
    if (!purchaseCode) return res.status(400).json({ error: 'Kode pembelian wajib diisi' });

    let purchase = await prisma.votingPurchase.findFirst({
      where: getPurchaseLookupWhere(purchaseCode),
    });
    if (!purchase) return res.status(404).json({ error: 'Kode pembelian tidak valid' });

    if (purchase.status === 'PAID') {
      return res.json({ status: 'PAID', message: 'Pembayaran sudah berhasil' });
    }
    if (['CANCELLED', 'EXPIRED'].includes(purchase.status)) {
      return res.json({ status: purchase.status, message: 'Transaksi sudah dibatalkan' });
    }

    // Reconcile with Midtrans — the buyer may have paid even though the popup closed.
    if (purchase.midtransOrderId) {
      try {
        await refreshVotingPurchasePaymentStatus(purchase.id);
        purchase = await prisma.votingPurchase.findUnique({ where: { id: purchase.id } });
      } catch (midtransError) {
        console.error('Gagal refresh sebelum membatalkan voting:', midtransError.message);
      }
    }

    if (purchase.status !== 'PENDING') {
      return res.json({ status: purchase.status, message: getPaymentMessage(purchase.status) });
    }

    // Still unpaid — cancel at Midtrans (best effort) and locally.
    if (purchase.midtransOrderId) {
      try {
        await cancelTransaction(purchase.midtransOrderId);
      } catch (cancelError) {
        console.error('Gagal membatalkan transaksi Midtrans voting:', cancelError.message);
      }
    }

    const updated = await prisma.votingPurchase.update({
      where: { id: purchase.id },
      data: { status: 'CANCELLED' },
    });
    res.json({ status: updated.status, message: 'Transaksi dibatalkan' });
  } catch (error) {
    res.status(500).json({ error: 'Gagal membatalkan transaksi', detail: error.message });
  }
});

router.post('/admin/events', authenticate, canManageVoting, upload.single('poster'), async (req, res) => {
  try {
    const posterPath = req.file ? `/uploads/${req.file.filename}` : null;
    const rejectCreate = (message) => {
      deleteUploadedFile(posterPath);
      return res.status(400).json({ error: message });
    };
    const posterError = validateVotingPoster(req.file);
    if (posterError) return rejectCreate(posterError);

    const title = String(req.body.title || '').trim();
    const description = String(req.body.description || '').trim();
    const location = String(req.body.location || '').trim();
    const startDate = req.body.startDate ? new Date(req.body.startDate) : null;
    const endDate = req.body.endDate ? new Date(req.body.endDate) : null;

    if (!title) return rejectCreate('Judul vote wajib diisi');
    if (title.length > 191) return rejectCreate('Judul vote maksimal 191 karakter');
    if (location.length > 191) return rejectCreate('Lokasi maksimal 191 karakter');
    if (startDate && Number.isNaN(startDate.getTime())) {
      return rejectCreate('Tanggal mulai tidak valid');
    }
    if (endDate && Number.isNaN(endDate.getTime())) {
      return rejectCreate('Tanggal selesai tidak valid');
    }
    if (startDate && endDate && endDate <= startDate) {
      return rejectCreate('Tanggal selesai harus setelah tanggal mulai');
    }

    const owner = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, name: true, phone: true, pengcabId: true },
    });
    if (!owner) {
      deleteUploadedFile(posterPath);
      return res.status(404).json({ error: 'Akun penyelenggara tidak ditemukan' });
    }

    const event = await prisma.$transaction(async (tx) => {
      const createdEvent = await tx.rekomendasiEvent.create({
        data: {
          namaEvent: title,
          jenisEvent: 'E-Voting',
          tanggalMulai: startDate,
          tanggalSelesai: endDate,
          lokasi: location || null,
          deskripsi: description || null,
          poster: posterPath,
          penyelenggara: owner.name,
          kontakPerson: owner.phone,
          status: 'DISETUJUI',
          userId: owner.id,
          pengcabId: owner.pengcabId,
        },
      });

      await tx.eventVotingConfig.create({
        data: {
          rekomendasiEventId: createdEvent.id,
          startDate,
          endDate,
          approvalStatus: 'PENDING',
        },
      });

      return tx.rekomendasiEvent.findUnique({
        where: { id: createdEvent.id },
        include: {
          votingConfig: {
            include: {
              categories: {
                include: { _count: { select: { nominees: true, votes: true } } },
              },
            },
          },
        },
      });
    });

    res.status(201).json({
      message: 'Vote berhasil dibuat dan diajukan ke super admin',
      event: normalizeEvent(event),
    });
  } catch (error) {
    if (req.file) deleteUploadedFile(`/uploads/${req.file.filename}`);
    res.status(500).json({ error: 'Gagal membuat vote', detail: error.message });
  }
});

router.put('/admin/events/:eventId/poster', authenticate, canManageVoting, upload.single('poster'), async (req, res) => {
  const posterPath = req.file ? `/uploads/${req.file.filename}` : null;
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) {
      deleteUploadedFile(posterPath);
      return res.status(400).json({ error: 'ID event tidak valid' });
    }
    if (!(await verifyEventOwnership(req, eventId))) {
      deleteUploadedFile(posterPath);
      return res.status(403).json({ error: 'Tidak memiliki akses ke event ini' });
    }
    if (!req.file) return res.status(400).json({ error: 'File poster wajib dipilih' });

    const posterError = validateVotingPoster(req.file);
    if (posterError) {
      deleteUploadedFile(posterPath);
      return res.status(400).json({ error: posterError });
    }

    const existing = await prisma.rekomendasiEvent.findUnique({
      where: { id: eventId },
      select: { poster: true, votingConfig: { select: { id: true } } },
    });
    if (!existing?.votingConfig) {
      deleteUploadedFile(posterPath);
      return res.status(404).json({ error: 'Vote tidak ditemukan' });
    }

    const event = await prisma.rekomendasiEvent.update({
      where: { id: eventId },
      data: { poster: posterPath },
      include: {
        votingConfig: {
          include: {
            categories: {
              include: { _count: { select: { nominees: true, votes: true } } },
            },
          },
        },
      },
    });

    if (existing.poster && existing.poster !== posterPath) deleteUploadedFile(existing.poster);
    res.json({ message: 'Poster vote berhasil disimpan', event: normalizeEvent(event) });
  } catch (error) {
    deleteUploadedFile(posterPath);
    res.status(500).json({ error: 'Gagal menyimpan poster vote', detail: error.message });
  }
});

// Rename a vote (title only). Votes, purchases, and results all reference the
// event by id, so renaming never touches any tally that has already been recorded.
router.patch('/admin/events/:eventId/title', authenticate, canManageVoting, async (req, res) => {
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke event ini' });

    const title = String(req.body.title || '').trim();
    if (!title) return res.status(400).json({ error: 'Judul vote wajib diisi' });
    if (title.length > 191) return res.status(400).json({ error: 'Judul vote maksimal 191 karakter' });

    const existing = await prisma.rekomendasiEvent.findUnique({
      where: { id: eventId },
      select: { id: true, votingConfig: { select: { id: true } } },
    });
    if (!existing?.votingConfig) return res.status(404).json({ error: 'Vote tidak ditemukan' });

    const event = await prisma.rekomendasiEvent.update({
      where: { id: eventId },
      data: { namaEvent: title },
      include: {
        votingConfig: {
          include: {
            categories: {
              include: { _count: { select: { nominees: true, votes: true } } },
            },
          },
        },
      },
    });

    res.json({ message: 'Judul vote berhasil diperbarui', event: normalizeEvent(event) });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memperbarui judul vote', detail: error.message });
  }
});

router.get('/admin/events', authenticate, canManageVoting, async (req, res) => {
  try {
    // Persetujuan vote kini diputuskan super admin sendiri, jadi admin melihat
    // seluruh pengajuan — termasuk yang masih menunggu atau ditolak — bukan hanya
    // yang sudah disetujui. Penyelenggara tetap hanya melihat miliknya.
    const where = isAdminRole(req.user.role)
      ? { votingConfig: { isNot: null } }
      : { userId: req.user.id, votingConfig: { isNot: null } };
    const events = await prisma.rekomendasiEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        votingConfig: { include: { categories: { include: { _count: { select: { nominees: true, votes: true } } } } } },
      },
    });
    res.json(events.map(normalizeEvent));
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat event penyelenggara', detail: error.message });
  }
});

router.get('/admin/wallet', authenticate, canManageVoting, async (req, res) => {
  try {
    const eventWhere = isAdminRole(req.user.role)
      ? { votingConfig: { is: { approvalStatus: 'APPROVED' } } }
      : { userId: req.user.id, votingConfig: { isNot: null } };
    const purchaseWhere = isAdminRole(req.user.role) ? {} : { event: { userId: req.user.id } };
    const withdrawalWhere = isAdminRole(req.user.role) ? {} : { userId: req.user.id };
    const ticketScope = isAdminRole(req.user.role) ? {} : { event: { userId: req.user.id } };
    const [purchases, paidTotals, paidByEvent, events, withdrawalByStatus, ticketSales, globalPools] = await Promise.all([
      prisma.votingPurchase.findMany({
        where: purchaseWhere,
        orderBy: { createdAt: 'desc' },
        take: 200,
        include: { event: { select: { id: true, namaEvent: true } } },
      }),
      prisma.votingPurchase.aggregate({
        where: { ...purchaseWhere, status: 'PAID' },
        _sum: {
          totalAmount: true,
          organizerShareAmount: true,
          pengdaShareAmount: true,
          adminFee: true,
          qrisFee: true,
          voteCount: true,
        },
        _count: true,
      }),
      prisma.votingPurchase.groupBy({
        by: ['rekomendasiEventId'],
        where: { ...purchaseWhere, status: 'PAID' },
        _sum: {
          totalAmount: true,
          organizerShareAmount: true,
          pengdaShareAmount: true,
          voteCount: true,
        },
        _count: true,
      }),
      prisma.rekomendasiEvent.findMany({
        where: eventWhere,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          namaEvent: true,
          penyelenggara: true,
          user: { select: { id: true, name: true } },
          votingConfig: {
            select: {
              approvalStatus: true,
              organizerSharePercent: true,
              pengdaSharePercent: true,
              developerSharePercent: true,
            },
          },
        },
      }),
      prisma.withdrawalRequest.groupBy({
        by: ['status', 'beneficiaryType'],
        where: withdrawalWhere,
        _sum: { amount: true },
      }),
      summarizeTicketSales(prisma, ticketScope),
      // Pool Pengda & Developer selalu global (vote + tiket, lintas penyelenggara)
      // karena keduanya memang satu kas, bukan saldo per penyelenggara.
      computeGlobalPools(),
    ]);

    // Organizer balances come from the penyelenggara request flow (beneficiaryType ORGANIZER).
    // Pengda/Developer payouts are separate pools recorded directly by super admin.
    const withdrawalSum = (statuses, beneficiary = 'ORGANIZER') => withdrawalByStatus
      .filter((item) => statuses.includes(item.status) && item.beneficiaryType === beneficiary)
      .reduce((sum, item) => sum + decimalToNumber(item._sum.amount), 0);
    // Saldo penyelenggara menggabungkan bagian vote dan bagian tiket — satu dompet,
    // satu pencairan. Angkanya harus sama dengan computeAvailableBalance yang
    // memvalidasi pengajuan pencairan, kalau tidak panel dan server berbeda pendapat.
    const votingOrganizerBalance = decimalToNumber(paidTotals._sum.organizerShareAmount);
    const organizerBalance = votingOrganizerBalance + ticketSales.organizerShare;
    const pendingWithdrawal = withdrawalSum(['PENDING', 'APPROVED']);
    const withdrawnAmount = withdrawalSum(['PAID']);
    const availableBalance = Math.max(0, organizerBalance - pendingWithdrawal - withdrawnAmount);
    const pengdaWithdrawn = withdrawalSum(['PAID'], 'PENGDA');
    const developerWithdrawn = withdrawalSum(['PAID'], 'DEVELOPER');

    const summary = {
      grossRevenue: decimalToNumber(paidTotals._sum.totalAmount) + ticketSales.grossRevenue,
      votingRevenue: decimalToNumber(paidTotals._sum.totalAmount),
      ticketRevenue: ticketSales.grossRevenue,
      organizerBalance,
      votingOrganizerBalance,
      ticketOrganizerBalance: ticketSales.organizerShare,
      soldTickets: ticketSales.soldTickets,
      ticketOrders: ticketSales.paidOrders,
      pengdaShare: decimalToNumber(paidTotals._sum.pengdaShareAmount),
      developerShare: 0,
      pengdaNetShare: decimalToNumber(paidTotals._sum.pengdaShareAmount),
      adminFee: decimalToNumber(paidTotals._sum.adminFee) + ticketSales.adminFee,
      qrisFee: decimalToNumber(paidTotals._sum.qrisFee) + ticketSales.qrisFee,
      paidVotes: paidTotals._sum.voteCount || 0,
      paidTransactions: paidTotals._count,
      pendingWithdrawal,
      withdrawnAmount,
      availableBalance,
      // Saldo tersedia realtime per pool (total bagian dikurangi penarikan yang sudah dicairkan).
      organizerWithdrawn: withdrawnAmount,
      organizerAvailable: availableBalance,
      pengdaWithdrawn,
      developerWithdrawn,
      // pengdaAvailable / developerAvailable are filled in after per-event split below.
      pengdaAvailable: 0,
      developerAvailable: 0,
    };

    const paidEventMap = new Map(paidByEvent.map((item) => [item.rekomendasiEventId, item]));
    // Pemahatan developer per event sudah dihitung per transaksi di computeGlobalPools;
    // pakai angka itu supaya baris di sini sama persis dengan panel rincian saldo.
    // Event yang tidak ada di pool (mis. milik penyelenggara yang konfigurasinya
    // belum disetujui) jatuh kembali ke hitungan agregat di bawah.
    const pooledVotingEvents = new Map(
      globalPools.byEvent.filter((row) => row.source === 'VOTING').map((row) => [row.eventId, row])
    );
    const eventSummaries = events.map((event) => {
      const paid = paidEventMap.get(event.id);
      const grossRevenue = decimalToNumber(paid?._sum.totalAmount);
      const pengdaShare = decimalToNumber(paid?._sum.pengdaShareAmount);
      const developerSharePercent = decimalToNumber(event.votingConfig?.developerSharePercent);
      const pooled = pooledVotingEvents.get(event.id);
      const split = pooled || splitPengdaDeveloper(grossRevenue, pengdaShare, developerSharePercent);
      return {
        eventId: event.id,
        eventName: event.namaEvent,
        organizerId: event.user?.id || null,
        organizerName: event.user?.name || event.penyelenggara || 'Tanpa penyelenggara',
        approvalStatus: event.votingConfig?.approvalStatus || 'PENDING',
        organizerSharePercent: decimalToNumber(event.votingConfig?.organizerSharePercent),
        pengdaSharePercent: decimalToNumber(event.votingConfig?.pengdaSharePercent),
        developerSharePercent,
        pengdaNetSharePercent: Math.max(0, decimalToNumber(event.votingConfig?.pengdaSharePercent) - developerSharePercent),
        grossRevenue,
        organizerBalance: decimalToNumber(paid?._sum.organizerShareAmount),
        pengdaShare,
        developerShare: split.developerShare,
        pengdaNetShare: split.pengdaNetShare,
        paidVotes: paid?._sum.voteCount || 0,
        paidTransactions: paid?._count || 0,
      };
    });
    // Pool Pengda & Developer adalah satu kas global lintas vote & tiket — diambil
    // apa adanya dari computeGlobalPools, yang juga dipakai memvalidasi pencairan.
    // Sebelumnya dijumlah ulang di sini dari baris event yang scope-nya mengikuti
    // pengguna, sehingga penyelenggara melihat "pool" yang bukan pool.
    summary.developerShare = globalPools.developerTotal;
    summary.pengdaNetShare = globalPools.pengdaNet;
    // `pengdaShare` tetap mengikuti scope pemanggil — kartu "Bagian Pengda" milik
    // penyelenggara harus menyebut jatah Pengda dari event MEREKA, bukan kas Pengda
    // se-Jabar. Yang global cuma dua baris di atas, dan hanya super admin melihatnya.
    summary.pengdaShare = decimalToNumber(paidTotals._sum.pengdaShareAmount) + ticketSales.pengdaShare;
    summary.pengdaAvailable = Math.max(0, summary.pengdaNetShare - pengdaWithdrawn);
    summary.developerAvailable = Math.max(0, summary.developerShare - developerWithdrawn);

    res.json({
      summary,
      events: eventSummaries,
      transactions: purchases.map((purchase) => ({
        id: purchase.id,
        purchaseCode: purchase.purchaseCode,
        eventId: purchase.rekomendasiEventId,
        eventName: purchase.event.namaEvent,
        buyerName: purchase.buyerName,
        voteCount: purchase.voteCount,
        status: purchase.status,
        totalAmount: decimalToNumber(purchase.totalAmount),
        adminFee: decimalToNumber(purchase.adminFee),
        qrisFee: decimalToNumber(purchase.qrisFee),
        organizerSharePercent: decimalToNumber(purchase.organizerSharePercent),
        pengdaSharePercent: decimalToNumber(purchase.pengdaSharePercent),
        organizerShareAmount: decimalToNumber(purchase.organizerShareAmount),
        pengdaShareAmount: decimalToNumber(purchase.pengdaShareAmount),
        paidAt: purchase.paidAt,
        createdAt: purchase.createdAt,
      })),
    });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat saldo voting', detail: error.message });
  }
});

// Detailed, paginated transaction history for the organizer. Unlike /admin/wallet
// (which caps at 200 rows and only exposes the buyer name), this exposes full
// buyer contact data and the nominee/category each purchase was cast for, plus
// filtering by status/event and free-text search.
const PURCHASE_STATUSES = ['PENDING', 'PAID', 'CANCELLED', 'EXPIRED'];

router.get('/admin/transactions', authenticate, canManageVoting, async (req, res) => {
  try {
    const { search = '', status = '', eventId = '', page = '1', limit = '20' } = req.query;
    const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const where = isAdminRole(req.user.role) ? {} : { event: { userId: req.user.id } };

    const parsedEventId = toId(eventId);
    if (parsedEventId) where.rekomendasiEventId = parsedEventId;

    const normalizedStatus = String(status).toUpperCase();
    if (PURCHASE_STATUSES.includes(normalizedStatus)) where.status = normalizedStatus;

    const term = String(search).trim();
    if (term) {
      where.OR = [
        { buyerName: { contains: term } },
        { buyerEmail: { contains: term } },
        { buyerPhone: { contains: term } },
        { purchaseCode: { contains: term } },
      ];
    }

    const [purchases, total, paidAgg] = await Promise.all([
      prisma.votingPurchase.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limitNum,
        include: { event: { select: { id: true, namaEvent: true } } },
      }),
      prisma.votingPurchase.count({ where }),
      prisma.votingPurchase.aggregate({
        where: { ...where, status: 'PAID' },
        _sum: { totalAmount: true, voteCount: true, organizerShareAmount: true },
        _count: true,
      }),
    ]);

    // VotingPurchase stores categoryId/nomineeId as plain ids (no relation), so
    // resolve their display names in one batched lookup each.
    const categoryIds = [...new Set(purchases.map((p) => p.categoryId).filter(Boolean))];
    const nomineeIds = [...new Set(purchases.map((p) => p.nomineeId).filter(Boolean))];
    const [categories, nominees] = await Promise.all([
      categoryIds.length
        ? prisma.votingCategory.findMany({ where: { id: { in: categoryIds } }, select: { id: true, title: true } })
        : [],
      nomineeIds.length
        ? prisma.votingNominee.findMany({ where: { id: { in: nomineeIds } }, select: { id: true, nomineeName: true } })
        : [],
    ]);
    const categoryMap = new Map(categories.map((c) => [c.id, c.title]));
    const nomineeMap = new Map(nominees.map((n) => [n.id, n.nomineeName]));

    res.json({
      data: purchases.map((purchase) => ({
        id: purchase.id,
        purchaseCode: purchase.purchaseCode,
        eventId: purchase.rekomendasiEventId,
        eventName: purchase.event?.namaEvent,
        buyerName: purchase.buyerName,
        buyerEmail: purchase.buyerEmail,
        buyerPhone: purchase.buyerPhone,
        categoryName: purchase.categoryId ? categoryMap.get(purchase.categoryId) || null : null,
        nomineeName: purchase.nomineeId ? nomineeMap.get(purchase.nomineeId) || null : null,
        voteCount: purchase.voteCount,
        usedVotes: purchase.usedVotes,
        status: purchase.status,
        paymentType: purchase.paymentType,
        totalAmount: decimalToNumber(purchase.totalAmount),
        adminFee: decimalToNumber(purchase.adminFee),
        qrisFee: decimalToNumber(purchase.qrisFee),
        grossAmount: decimalToNumber(purchase.grossAmount),
        organizerShareAmount: decimalToNumber(purchase.organizerShareAmount),
        organizerSharePercent: decimalToNumber(purchase.organizerSharePercent),
        paidAt: purchase.paidAt,
        createdAt: purchase.createdAt,
      })),
      total,
      page: pageNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
      summary: {
        totalRecords: total,
        paidTransactions: paidAgg._count,
        paidVotes: paidAgg._sum.voteCount || 0,
        paidRevenue: decimalToNumber(paidAgg._sum.totalAmount),
        organizerShare: decimalToNumber(paidAgg._sum.organizerShareAmount),
      },
    });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat riwayat transaksi', detail: error.message });
  }
});

router.get('/admin/event/:eventId/config', authenticate, canManageVoting, async (req, res) => {
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke event ini' });

    let config = await prisma.eventVotingConfig.findUnique({
      where: { rekomendasiEventId: eventId },
      include: includeConfig,
    });
    if (!config) {
      config = await prisma.eventVotingConfig.create({
        data: { rekomendasiEventId: eventId },
        include: includeConfig,
      });
    }
    res.json(normalizeVotingConfig(config));
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat konfigurasi voting', detail: error.message });
  }
});

router.put('/admin/event/:eventId/config', authenticate, canManageVoting, async (req, res) => {
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke event ini' });

    const existingConfig = await prisma.eventVotingConfig.findUnique({
      where: { rekomendasiEventId: eventId },
      select: { approvalStatus: true, pengdaSharePercent: true },
    });
    if (req.body.enabled && existingConfig?.approvalStatus !== 'APPROVED') {
      return res.status(400).json({
        error: 'E-voting belum disetujui super admin. Voting belum dapat diaktifkan.',
      });
    }

    const data = {
      enabled: !!req.body.enabled,
      isPaid: !!req.body.isPaid,
      pricePerVote: Number(req.body.pricePerVote) || 0,
      startDate: req.body.startDate ? new Date(req.body.startDate) : null,
      endDate: req.body.endDate ? new Date(req.body.endDate) : null,
      // Setelan tampilan arena — hanya disentuh bila dikirim, supaya panel
      // versi lama yang belum mengenalnya tidak mematikannya diam-diam.
      ...(req.body.tampilkanPapanPendukung !== undefined && { tampilkanPapanPendukung: !!req.body.tampilkanPapanPendukung }),
      ...(req.body.tampilkanRiwayatPendukung !== undefined && { tampilkanRiwayatPendukung: !!req.body.tampilkanRiwayatPendukung }),
      ...(req.body.tampilanVote !== undefined && { tampilanVote: req.body.tampilanVote === 'PERSEN' ? 'PERSEN' : 'JUMLAH' }),
    };

    const config = await prisma.eventVotingConfig.upsert({
      where: { rekomendasiEventId: eventId },
      create: { rekomendasiEventId: eventId, ...data },
      update: data,
      include: includeConfig,
    });

    // A publicly-enabled voting must have its event marked DISETUJUI, otherwise
    // the public listing and /purchase reject it ("Voting berbayar tidak
    // tersedia"). Enabling already requires approvalStatus APPROVED, so keep the
    // event status in sync here. Idempotent: only touches events not yet DISETUJUI.
    if (data.enabled) {
      await prisma.rekomendasiEvent.updateMany({
        where: { id: eventId, status: { not: 'DISETUJUI' } },
        data: { status: 'DISETUJUI', approvedPengdaAt: new Date() },
      });
    }

    res.json(normalizeVotingConfig(config));
  } catch (error) {
    res.status(500).json({ error: 'Gagal menyimpan konfigurasi voting', detail: error.message });
  }
});

// Persetujuan vote & bagi hasil — hanya oleh super admin, tidak lagi lewat
// FORBASI Pusat. Aturannya: total 100%, status event ikut DISETUJUI/DITOLAK,
// dan penolakan/penundaan mematikan voting.
router.patch('/admin/event/:eventId/approval', authenticate, (req, res, next) => {
  if (isSuperRole(req.user?.role)) return next();
  return res.status(403).json({ error: 'Hanya super admin yang dapat menyetujui vote' });
}, externalVotingCtrl.updateApproval);

/* Tarif biaya admin khusus satu event, hanya super admin.
 *
 * Dikosongkan berarti kembali mengikuti tarif bawaan aplikasi — berbeda dari
 * menyetelnya ke angka yang kebetulan sama, karena event yang mengikuti bawaan
 * ikut berubah saat bawaannya diubah.
 *
 * Tarif yang berlaku dibekukan ke tiap baris pembelian saat checkout dibuat,
 * jadi mengubahnya di sini tidak pernah menyentuh transaksi yang sudah jalan.
 */
router.patch('/admin/event/:eventId/admin-fee', authenticate, async (req, res) => {
  try {
    if (!isSuperRole(req.user?.role)) {
      return res.status(403).json({ error: 'Hanya super admin yang dapat mengatur biaya admin' });
    }

    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });

    const existing = await prisma.eventVotingConfig.findUnique({
      where: { rekomendasiEventId: eventId },
      select: { id: true },
    });
    if (!existing) return res.status(404).json({ error: 'Konfigurasi voting tidak ditemukan' });

    /* Kosong/null = ikut bawaan. Selain itu wajib bilangan bulat tak negatif. */
    const bacaTarif = (nilai, label) => {
      if (nilai === null || nilai === undefined || nilai === '') return { nilai: null };
      const n = Number(nilai);
      if (!Number.isFinite(n) || n < 0) return { pesan: `${label} harus angka nol atau lebih.` };
      if (n > 1000000) return { pesan: `${label} tidak masuk akal sebesar itu.` };
      return { nilai: Math.round(n) };
    };

    const perVote = bacaTarif(req.body?.adminFeePerVote, 'Biaya admin per vote');
    if (perVote.pesan) return res.status(400).json({ error: perVote.pesan });
    const maksimum = bacaTarif(req.body?.adminFeeMax, 'Batas biaya admin');
    if (maksimum.pesan) return res.status(400).json({ error: maksimum.pesan });

    if (perVote.nilai !== null && maksimum.nilai !== null && maksimum.nilai < perVote.nilai) {
      return res.status(400).json({ error: 'Batas biaya admin tidak boleh lebih kecil dari biaya per vote.' });
    }

    const config = await prisma.eventVotingConfig.update({
      where: { rekomendasiEventId: eventId },
      data: { adminFeePerVote: perVote.nilai, adminFeeMax: maksimum.nilai },
      include: includeConfig,
    });

    res.json(normalizeVotingConfig(config));
  } catch (error) {
    res.status(500).json({ error: 'Gagal menyimpan biaya admin', detail: error.message });
  }
});

/* Saklar izin sinkronisasi FORBASI, hanya super admin.
 *
 * Dipisahkan dari `enabled` (yang menyalakan voting-nya) karena yang diatur di
 * sini bukan jalannya voting, melainkan akses ke data peserta di server pusat —
 * dan itu tidak selayaknya ikut menyala hanya karena sebuah event dibuka. */
router.patch('/admin/event/:eventId/sinkron-forbasi', authenticate, async (req, res) => {
  try {
    if (!isSuperRole(req.user?.role)) {
      return res.status(403).json({ error: 'Hanya super admin yang dapat mengatur akses sinkronisasi FORBASI' });
    }

    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });

    const existing = await prisma.eventVotingConfig.findUnique({
      where: { rekomendasiEventId: eventId },
      select: { id: true },
    });
    if (!existing) return res.status(404).json({ error: 'Konfigurasi voting tidak ditemukan' });

    const aktif = req.body?.sinkronForbasiAktif === true || req.body?.sinkronForbasiAktif === 'true';
    const config = await prisma.eventVotingConfig.update({
      where: { rekomendasiEventId: eventId },
      data: { sinkronForbasiAktif: aktif },
      include: includeConfig,
    });

    res.json(normalizeVotingConfig(config));
  } catch (error) {
    res.status(500).json({ error: 'Gagal menyimpan akses sinkronisasi FORBASI', detail: error.message });
  }
});

router.patch('/admin/event/:eventId/developer-share', authenticate, canManageVoting, async (req, res) => {
  try {
    if (!isSuperRole(req.user?.role)) {
      return res.status(403).json({ error: 'Hanya super admin yang dapat mengatur persentase developer' });
    }

    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });

    const existingConfig = await prisma.eventVotingConfig.findUnique({
      where: { rekomendasiEventId: eventId },
      select: { pengdaSharePercent: true },
    });
    if (!existingConfig) return res.status(404).json({ error: 'Konfigurasi voting tidak ditemukan' });

    const developerSharePercent = clampPercent(req.body.developerSharePercent);
    const pengdaSharePercent = decimalToNumber(existingConfig.pengdaSharePercent);
    if (developerSharePercent > pengdaSharePercent) {
      return res.status(400).json({
        error: `Persentase developer tidak boleh melebihi bagian Pengda (${pengdaSharePercent}%).`,
      });
    }

    const config = await prisma.eventVotingConfig.update({
      where: { rekomendasiEventId: eventId },
      data: { developerSharePercent },
      include: includeConfig,
    });

    res.json(normalizeVotingConfig(config));
  } catch (error) {
    res.status(500).json({ error: 'Gagal menyimpan persentase developer', detail: error.message });
  }
});

/* Setelan kategori yang dikirim panel penyelenggara: jadwal sendiri dan batas
 * vote gratis per orang. Hanya field yang dikirim yang dibaca, supaya sakelar
 * aktif/nonaktif tidak menghapus jadwal. Mengembalikan { data } atau { error }. */
const bacaSetelanKategori = (body) => {
  const data = {};
  if (body.maxVotesPerVoter !== undefined) {
    const batas = Number(body.maxVotesPerVoter);
    if (!Number.isInteger(batas) || batas < 0) return { error: 'Batas vote per orang harus bilangan bulat 0 atau lebih (0 = tanpa batas)' };
    data.maxVotesPerVoter = batas;
  }
  if (body.ikutiJadwalArena !== undefined) {
    const ikut = body.ikutiJadwalArena === true || body.ikutiJadwalArena === 'true';
    data.ikutiJadwalArena = ikut;
    if (!ikut) {
      const baca = (nilai) => (nilai ? new Date(nilai) : null);
      const mulai = baca(body.startDate);
      const selesai = baca(body.endDate);
      if (mulai && Number.isNaN(mulai.getTime())) return { error: 'Tanggal mulai kategori tidak valid' };
      if (selesai && Number.isNaN(selesai.getTime())) return { error: 'Tanggal selesai kategori tidak valid' };
      if (!mulai && !selesai) return { error: 'Isi tanggal mulai atau selesai kategori, atau pilih ikuti jadwal arena' };
      if (mulai && selesai && selesai <= mulai) return { error: 'Tanggal selesai kategori harus setelah tanggal mulai' };
      data.startDate = mulai;
      data.endDate = selesai;
    } else {
      // Kembali mengikuti arena: jadwal lama dibuang supaya tidak menyala lagi
      // diam-diam saat sakelar dimatikan kembali.
      data.startDate = null;
      data.endDate = null;
    }
  }
  return { data };
};

router.post('/admin/event/:eventId/categories', authenticate, canManageVoting, async (req, res) => {
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke event ini' });
    if (!req.body.title?.trim()) return res.status(400).json({ error: 'Judul kategori wajib diisi' });
    const setelan = bacaSetelanKategori(req.body);
    if (setelan.error) return res.status(400).json({ error: setelan.error });

    const config = await prisma.eventVotingConfig.upsert({
      where: { rekomendasiEventId: eventId },
      create: { rekomendasiEventId: eventId },
      update: {},
    });

    const category = await prisma.votingCategory.create({
      data: {
        configId: config.id,
        title: req.body.title.trim(),
        description: req.body.description || null,
        mode: req.body.mode === 'PERSONAL' ? 'PERSONAL' : 'TEAM',
        position: req.body.position || null,
        order: Number.parseInt(req.body.order, 10) || 0,
        ...setelan.data,
      },
      include: { _count: { select: { nominees: true, votes: true } } },
    });
    res.status(201).json(category);
  } catch (error) {
    res.status(500).json({ error: 'Gagal membuat kategori voting', detail: error.message });
  }
});

router.put('/admin/categories/:categoryId', authenticate, canManageVoting, async (req, res) => {
  try {
    const categoryId = toId(req.params.categoryId);
    if (!categoryId) return res.status(400).json({ error: 'ID kategori tidak valid' });
    const eventId = await getEventIdForCategory(categoryId);
    if (!eventId) return res.status(404).json({ error: 'Kategori tidak ditemukan' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke kategori ini' });
    if (req.body.title !== undefined && !String(req.body.title).trim()) {
      return res.status(400).json({ error: 'Judul kategori wajib diisi' });
    }
    const setelan = bacaSetelanKategori(req.body);
    if (setelan.error) return res.status(400).json({ error: setelan.error });

    const category = await prisma.votingCategory.update({
      where: { id: categoryId },
      data: {
        ...setelan.data,
        ...(req.body.title !== undefined && { title: String(req.body.title).trim() }),
        ...(req.body.description !== undefined && { description: req.body.description || null }),
        ...(req.body.mode !== undefined && { mode: req.body.mode === 'PERSONAL' ? 'PERSONAL' : 'TEAM' }),
        ...(req.body.position !== undefined && { position: req.body.position || null }),
        ...(req.body.isActive !== undefined && { isActive: !!req.body.isActive }),
        ...(req.body.order !== undefined && { order: Number.parseInt(req.body.order, 10) || 0 }),
      },
      include: { _count: { select: { nominees: true, votes: true } } },
    });
    res.json(category);
  } catch (error) {
    res.status(500).json({ error: 'Gagal memperbarui kategori', detail: error.message });
  }
});

router.delete('/admin/categories/:categoryId', authenticate, canManageVoting, async (req, res) => {
  try {
    const categoryId = toId(req.params.categoryId);
    if (!categoryId) return res.status(400).json({ error: 'ID kategori tidak valid' });
    const eventId = await getEventIdForCategory(categoryId);
    if (!eventId) return res.status(404).json({ error: 'Kategori tidak ditemukan' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke kategori ini' });
    await prisma.votingCategory.delete({ where: { id: categoryId } });
    res.json({ message: 'Kategori voting berhasil dihapus' });
  } catch (error) {
    res.status(500).json({ error: 'Gagal menghapus kategori', detail: error.message });
  }
});

router.get('/admin/categories/:categoryId/nominees', authenticate, canManageVoting, async (req, res) => {
  try {
    const categoryId = toId(req.params.categoryId);
    if (!categoryId) return res.status(400).json({ error: 'ID kategori tidak valid' });
    const eventId = await getEventIdForCategory(categoryId);
    if (!eventId) return res.status(404).json({ error: 'Kategori tidak ditemukan' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke kategori ini' });
    const nominees = await prisma.votingNominee.findMany({ where: { categoryId }, orderBy: { voteCount: 'desc' } });
    res.json(nominees);
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat nominee', detail: error.message });
  }
});

router.post('/admin/categories/:categoryId/nominees', authenticate, canManageVoting, upload.single('nomineePhoto'), async (req, res) => {
  try {
    const categoryId = toId(req.params.categoryId);
    if (!categoryId) return res.status(400).json({ error: 'ID kategori tidak valid' });
    const eventId = await getEventIdForCategory(categoryId);
    if (!eventId) return res.status(404).json({ error: 'Kategori tidak ditemukan' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke kategori ini' });
    if (!req.body.nomineeName?.trim()) return res.status(400).json({ error: 'Nama nominee wajib diisi' });

    const nominee = await prisma.votingNominee.create({
      data: {
        categoryId,
        nomineeName: req.body.nomineeName.trim(),
        nomineeSubtitle: req.body.nomineeSubtitle || null,
        nomineePhoto: req.file ? `/uploads/${req.file.filename}` : req.body.nomineePhotoUrl || null,
      },
    });
    res.status(201).json(nominee);
  } catch (error) {
    res.status(500).json({ error: 'Gagal menambah nominee', detail: error.message });
  }
});

/* Penjaga bersama dua endpoint di bawah: event ini memang diizinkan menarik
   data dari FORBASI pusat. Izinnya dipegang super admin per event — tanpa itu
   setiap penyelenggara voting bisa memanen daftar klub pusat sesukanya. */
async function pastikanBolehSinkron(req, res, categoryId) {
  if (!categoryId) { res.status(400).json({ error: 'ID kategori tidak valid' }); return null; }
  const eventId = await getEventIdForCategory(categoryId);
  if (!eventId) { res.status(404).json({ error: 'Kategori tidak ditemukan' }); return null; }
  if (!(await verifyEventOwnership(req, eventId))) {
    res.status(403).json({ error: 'Tidak memiliki akses ke kategori ini' });
    return null;
  }
  if (!isForbasiConfigured()) {
    res.status(503).json({ error: 'Integrasi FORBASI belum aktif di server ini.' });
    return null;
  }
  const config = await prisma.eventVotingConfig.findUnique({
    where: { rekomendasiEventId: eventId },
    select: { sinkronForbasiAktif: true },
  });
  if (!config?.sinkronForbasiAktif) {
    res.status(403).json({ error: 'Sinkronisasi FORBASI belum diaktifkan super admin untuk event ini.' });
    return null;
  }
  return { eventId };
}

/* Nomor lomba Kejurda yang berpeserta, untuk dialog pemilihan sebelum sinkron.
   Jumlah klubnya ikut dikirim supaya panitia tahu apa yang akan masuk sebelum
   menekan tombolnya, bukan sesudah. */
router.get('/admin/categories/:categoryId/forbasi-kategori', authenticate, canManageVoting, async (req, res) => {
  try {
    const categoryId = toId(req.params.categoryId);
    if (!(await pastikanBolehSinkron(req, res, categoryId))) return;

    const { categories } = await fetchKejurdaKlub({ eventId: req.query.forbasiEventId || null });
    res.json({ categories });
  } catch (error) {
    console.error('Ambil kategori Kejurda FORBASI error:', error);
    res.status(502).json({ error: 'Gagal menarik daftar nomor lomba dari FORBASI pusat', detail: error.message });
  }
});

/* Tarik klub peserta Kejurda FORBASI pusat menjadi nominee kategori ini.
 *
 * Panitia tidak perlu mengetik ulang ratusan nama klub berikut asal sekolah dan
 * logonya — daftar itu sudah ada di pusat, dan pusat hanya menyerahkan yang
 * pendaftarannya lunas.
 *
 * Tidak pernah menghapus apa pun. Nominee yang hilang dari daftar pusat
 * dibiarkan berdiri: suaranya sudah terlanjur masuk dan riwayat tidak boleh
 * bolong — panitia sendiri yang memutuskan menonaktifkannya. Pencocokan memakai
 * nama klub, sehingga menekan tombolnya dua kali tidak menggandakan siapa pun.
 */
router.post('/admin/categories/:categoryId/nominees/sinkron-forbasi', authenticate, canManageVoting, async (req, res) => {
  try {
    const categoryId = toId(req.params.categoryId);
    if (!(await pastikanBolehSinkron(req, res, categoryId))) return;

    /* Event Kejurda di pusat, bukan event voting di sini — dua penomoran yang
       berbeda, dan menyamakannya akan menarik daftar milik event lain. */
    const forbasiEventId = req.body?.forbasiEventId || null;
    /* Nomor lomba yang dipilih panitia di dialog. Kosong berarti semua, sama
       seperti di pusat — tapi dialognya selalu meminta pilihan lebih dulu. */
    const categoryIds = Array.isArray(req.body?.categoryIds)
      ? req.body.categoryIds.map((v) => parseInt(v, 10)).filter((v) => Number.isFinite(v) && v > 0)
      : [];

    const { data: klub } = await fetchKejurdaKlub({ eventId: forbasiEventId, categoryIds });
    if (!klub.length) {
      return res.json({ message: 'Tidak ada klub lunas pada nomor lomba yang dipilih.', ditambah: 0, diperbarui: 0, total: 0 });
    }

    const kunci = (nama) => String(nama || '').trim().toLowerCase();
    const terpasang = new Map(
      (await prisma.votingNominee.findMany({ where: { categoryId } }))
        .map((n) => [kunci(n.nomineeName), n])
    );

    let ditambah = 0;
    let diperbarui = 0;
    for (const k of klub) {
      const nama = String(k.club_name || '').trim();
      if (!nama) continue;
      const lama = terpasang.get(kunci(nama));

      if (!lama) {
        await prisma.votingNominee.create({
          data: {
            categoryId,
            nomineeName: nama,
            nomineeSubtitle: k.school_name || null,
            nomineePhoto: k.logo_url || null,
          },
        });
        ditambah += 1;
        continue;
      }

      /* Foto unggahan panitia tersimpan sebagai jalur lokal (/uploads/…),
         sedangkan hasil sinkronisasi selalu URL penuh. Hanya yang kedua yang
         boleh disegarkan, supaya penyuntingan manual tidak terhapus diam-diam. */
      const fotoHasilSinkron = !lama.nomineePhoto || lama.nomineePhoto.startsWith('http') || lama.nomineePhoto.startsWith('/api/forbasi-berkas/');
      const perubahan = {};
      if ((lama.nomineeSubtitle || null) !== (k.school_name || null)) {
        perubahan.nomineeSubtitle = k.school_name || null;
      }
      if (fotoHasilSinkron && (lama.nomineePhoto || null) !== (k.logo_url || null)) {
        perubahan.nomineePhoto = k.logo_url || null;
      }
      if (Object.keys(perubahan).length) {
        await prisma.votingNominee.update({ where: { id: lama.id }, data: perubahan });
        diperbarui += 1;
      }
    }

    res.json({
      message: `Sinkronisasi selesai: ${ditambah} nominee baru, ${diperbarui} diperbarui, dari ${klub.length} klub lunas.`,
      ditambah,
      diperbarui,
      total: klub.length,
    });
  } catch (error) {
    console.error('Sinkron nominee FORBASI error:', error);
    res.status(502).json({ error: 'Gagal menarik data klub dari FORBASI pusat', detail: error.message });
  }
});

router.put('/admin/nominees/:nomineeId', authenticate, canManageVoting, upload.single('nomineePhoto'), async (req, res) => {
  try {
    const nomineeId = toId(req.params.nomineeId);
    if (!nomineeId) return res.status(400).json({ error: 'ID nominee tidak valid' });
    const eventId = await getEventIdForNominee(nomineeId);
    if (!eventId) return res.status(404).json({ error: 'Nominee tidak ditemukan' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke nominee ini' });

    // Only touch fields that were actually sent, so a status toggle never wipes
    // the name/subtitle and an edit never changes the active flag.
    const data = {};
    if (req.body.nomineeName !== undefined) {
      const name = String(req.body.nomineeName).trim();
      if (!name) return res.status(400).json({ error: 'Nama nominee wajib diisi' });
      data.nomineeName = name;
    }
    if (req.body.nomineeSubtitle !== undefined) {
      data.nomineeSubtitle = String(req.body.nomineeSubtitle).trim() || null;
    }
    if (req.file) data.nomineePhoto = `/uploads/${req.file.filename}`;
    if (req.body.clearPhoto === 'true') data.nomineePhoto = null;
    if (req.body.isActive !== undefined) {
      data.isActive = req.body.isActive === true || req.body.isActive === 'true';
    }

    const nominee = await prisma.votingNominee.update({ where: { id: nomineeId }, data });
    res.json(nominee);
  } catch (error) {
    res.status(500).json({ error: 'Gagal memperbarui nominee', detail: error.message });
  }
});

// Nominees are never hard-deleted (votes/history must stay intact). Organizers
// deactivate them instead via PUT { isActive: false }.
router.delete('/admin/nominees/:nomineeId', authenticate, canManageVoting, async (req, res) => {
  return res.status(400).json({
    error: 'Nominee tidak dapat dihapus. Nonaktifkan nominee agar tidak tampil di voting publik.',
  });
});

router.get('/admin/event/:eventId/results', authenticate, canManageVoting, async (req, res) => {
  try {
    const eventId = toId(req.params.eventId);
    if (!eventId) return res.status(400).json({ error: 'ID event tidak valid' });
    if (!(await verifyEventOwnership(req, eventId))) return res.status(403).json({ error: 'Tidak memiliki akses ke event ini' });

    const config = await prisma.eventVotingConfig.findUnique({
      where: { rekomendasiEventId: eventId },
      include: includeConfig,
    });
    if (!config) return res.json({ categories: [], totalVotes: 0, pricePerVote: 0, isPaid: false });

    const totalVotes = config.categories.reduce((sum, category) => sum + category._count.votes, 0);
    res.json({
      categories: config.categories,
      totalVotes,
      pricePerVote: decimalToNumber(config.pricePerVote),
      isPaid: config.isPaid,
      approvalStatus: config.approvalStatus,
      organizerSharePercent: decimalToNumber(config.organizerSharePercent),
      pengdaSharePercent: decimalToNumber(config.pengdaSharePercent),
    });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat hasil voting', detail: error.message });
  }
});

// ==================== PENCAIRAN / WITHDRAWAL ====================

const withdrawalStatusLabel = {
  PENDING: 'Menunggu verifikasi',
  APPROVED: 'Disetujui, menunggu transfer',
  PAID: 'Dana sudah ditransfer',
  REJECTED: 'Ditolak',
};

const withdrawalBeneficiaryLabel = {
  ORGANIZER: 'Penyelenggara',
  PENGDA: 'Pengda',
  DEVELOPER: 'Developer',
};

const serializeWithdrawal = (item) => ({
  id: item.id,
  userId: item.userId,
  userName: item.user?.name || null,
  userEmail: item.user?.email || null,
  beneficiaryType: item.beneficiaryType || 'ORGANIZER',
  beneficiaryLabel: withdrawalBeneficiaryLabel[item.beneficiaryType] || 'Penyelenggara',
  amount: decimalToNumber(item.amount),
  bankName: item.bankName,
  accountNumber: item.accountNumber,
  accountHolder: item.accountHolder,
  note: item.note,
  status: item.status,
  statusLabel: withdrawalStatusLabel[item.status] || item.status,
  adminNote: item.adminNote,
  // Saldo akhir snapshot (remaining balance after this withdrawal was paid); null until PAID.
  balanceAfter: item.balanceAfter === null || item.balanceAfter === undefined ? null : decimalToNumber(item.balanceAfter),
  processedById: item.processedById,
  processedAt: item.processedAt,
  createdAt: item.createdAt,
  updatedAt: item.updatedAt,
});

// Compute spendable balance for a given user (organizer paid share minus non-rejected withdrawals)
const computeAvailableBalance = async (userId) => {
  const [paidAgg, ticketShare, withdrawalAgg] = await Promise.all([
    prisma.votingPurchase.aggregate({
      where: { status: 'PAID', event: { userId } },
      _sum: { organizerShareAmount: true },
    }),
    sumTicketOrganizerShare(prisma, userId),
    prisma.withdrawalRequest.aggregate({
      where: { userId, beneficiaryType: 'ORGANIZER', status: { in: ['PENDING', 'APPROVED', 'PAID'] } },
      _sum: { amount: true },
    }),
  ]);
  const votingBalance = decimalToNumber(paidAgg._sum.organizerShareAmount);
  const organizerBalance = votingBalance + ticketShare;
  const reserved = decimalToNumber(withdrawalAgg._sum.amount);
  return {
    organizerBalance,
    votingBalance,
    ticketBalance: ticketShare,
    reserved,
    availableBalance: Math.max(0, organizerBalance - reserved),
  };
};

// Saldo akhir = total organizer earnings minus everything already cashed out (PAID).
// Call after a withdrawal's status is set to PAID to snapshot the remaining balance.
const computeRemainingBalance = async (userId) => {
  const [paidAgg, ticketShare, withdrawnAgg] = await Promise.all([
    prisma.votingPurchase.aggregate({
      where: { status: 'PAID', event: { userId } },
      _sum: { organizerShareAmount: true },
    }),
    sumTicketOrganizerShare(prisma, userId),
    prisma.withdrawalRequest.aggregate({
      where: { userId, beneficiaryType: 'ORGANIZER', status: 'PAID' },
      _sum: { amount: true },
    }),
  ]);
  const earned = decimalToNumber(paidAgg._sum.organizerShareAmount) + ticketShare;
  return Math.max(0, earned - decimalToNumber(withdrawnAgg._sum.amount));
};

// Global Pengda/Developer pools across every APPROVED event, vote + tiket sekaligus.
// Pengda gross is the raw pengda share; developer is carved out of it (capped at the
// pengda share of each transaction); pengdaNet is what's left for Pengda afterwards.
//
// Perhitungannya dipindah ke lib/revenueShare supaya panel rincian per transaksi
// (/api/saldo) dan validasi pencairan di sini tidak bisa lagi berbeda: keduanya
// memahat per transaksi dengan rumus yang sama. Bentuk kembaliannya sengaja tidak
// berubah — `byEvent` cuma tambahan, pemanggil lama tidak perlu ikut menyesuaikan.
const computeGlobalPools = () => computeSharePools(prisma);

// Available balance for a global pool (PENGDA / DEVELOPER) = pool total minus everything
// already recorded as paid out for that beneficiary.
const computePoolBalance = async (beneficiaryType) => {
  const [pools, paidAgg] = await Promise.all([
    computeGlobalPools(),
    prisma.withdrawalRequest.aggregate({
      where: { beneficiaryType, status: 'PAID' },
      _sum: { amount: true },
    }),
  ]);
  const total = beneficiaryType === 'DEVELOPER' ? pools.developerTotal : pools.pengdaNet;
  const withdrawn = decimalToNumber(paidAgg._sum.amount);
  return { total, withdrawn, availableBalance: Math.max(0, total - withdrawn) };
};

// Dompet tiap penyelenggara yang punya pengajuan, dirinci per event, supaya super
// admin bisa melihat dari event mana saldo yang diminta berasal sebelum menyetujui.
// Saldo tetap satu dompet per penyelenggara (vote + tiket) — angka per event hanya
// asal-usulnya, bukan saldo terpisah; karena itu totalnya harus sama dengan
// computeAvailableBalance yang memvalidasi pengajuan.
const computeOrganizerWallets = async (userIds) => {
  if (!userIds.length) return {};
  const [events, voteByEvent, ticketByEvent, withdrawalByUser] = await Promise.all([
    prisma.rekomendasiEvent.findMany({
      where: {
        userId: { in: userIds },
        OR: [{ votingConfig: { isNot: null } }, { ticketConfig: { isNot: null } }],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        userId: true,
        namaEvent: true,
        penyelenggara: true,
        lokasi: true,
        tanggalMulai: true,
        tanggalSelesai: true,
        poster: true,
        votingConfig: { select: { approvalStatus: true } },
        ticketConfig: { select: { id: true } },
      },
    }),
    prisma.votingPurchase.groupBy({
      by: ['rekomendasiEventId'],
      where: { status: 'PAID', event: { userId: { in: userIds } } },
      _sum: { totalAmount: true, organizerShareAmount: true, voteCount: true },
      _count: true,
    }),
    prisma.ticketOrder.groupBy({
      by: ['rekomendasiEventId'],
      where: { status: { in: TICKET_EARNED_STATUSES }, event: { userId: { in: userIds } } },
      _sum: { totalAmount: true, organizerShareAmount: true, quantity: true },
      _count: true,
    }),
    prisma.withdrawalRequest.groupBy({
      by: ['userId', 'status'],
      where: { userId: { in: userIds }, beneficiaryType: 'ORGANIZER' },
      _sum: { amount: true },
      _count: true,
    }),
  ]);

  const voteMap = new Map(voteByEvent.map((row) => [row.rekomendasiEventId, row]));
  const ticketMap = new Map(ticketByEvent.map((row) => [row.rekomendasiEventId, row]));

  const wallets = {};
  const walletFor = (userId) => {
    if (!wallets[userId]) {
      wallets[userId] = {
        earned: 0, votingEarned: 0, ticketEarned: 0,
        withdrawn: 0, reserved: 0, availableBalance: 0,
        paidCount: 0, events: [],
      };
    }
    return wallets[userId];
  };

  events.forEach((event) => {
    const vote = voteMap.get(event.id);
    const ticket = ticketMap.get(event.id);
    const votingShare = decimalToNumber(vote?._sum.organizerShareAmount);
    const ticketShare = decimalToNumber(ticket?._sum.organizerShareAmount);
    const wallet = walletFor(event.userId);
    wallet.votingEarned += votingShare;
    wallet.ticketEarned += ticketShare;
    wallet.events.push({
      id: event.id,
      namaEvent: event.namaEvent,
      penyelenggara: event.penyelenggara,
      lokasi: event.lokasi,
      tanggalMulai: event.tanggalMulai,
      tanggalSelesai: event.tanggalSelesai,
      poster: event.poster,
      votingApproval: event.votingConfig?.approvalStatus || null,
      hasTicketing: !!event.ticketConfig,
      grossRevenue: decimalToNumber(vote?._sum.totalAmount) + decimalToNumber(ticket?._sum.totalAmount),
      votingShare,
      ticketShare,
      organizerShare: votingShare + ticketShare,
      paidVotes: vote?._sum.voteCount || 0,
      voteTransactions: vote?._count || 0,
      soldTickets: ticket?._sum.quantity || 0,
      ticketOrders: ticket?._count || 0,
    });
  });

  withdrawalByUser.forEach((row) => {
    const wallet = walletFor(row.userId);
    const amount = decimalToNumber(row._sum.amount);
    if (row.status === 'PAID') {
      wallet.withdrawn += amount;
      wallet.paidCount += row._count;
    } else if (row.status === 'PENDING' || row.status === 'APPROVED') {
      wallet.reserved += amount;
    }
  });

  Object.values(wallets).forEach((wallet) => {
    wallet.earned = wallet.votingEarned + wallet.ticketEarned;
    wallet.availableBalance = Math.max(0, wallet.earned - wallet.withdrawn - wallet.reserved);
    wallet.events.sort((a, b) => b.organizerShare - a.organizerShare);
  });
  return wallets;
};

// List withdrawals (own for penyelenggara, all for admin)
router.get('/admin/withdrawals', authenticate, canManageVoting, async (req, res) => {
  try {
    const isAdmin = isAdminRole(req.user.role);
    const where = isAdmin
      ? (req.query.status ? { status: req.query.status } : {})
      : { userId: req.user.id };
    const [withdrawals, balance, pengdaPool, developerPool] = await Promise.all([
      prisma.withdrawalRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 200,
        include: { user: { select: { name: true, email: true } } },
      }),
      isAdmin ? Promise.resolve(null) : computeAvailableBalance(req.user.id),
      isAdmin ? computePoolBalance('PENGDA') : Promise.resolve(null),
      isAdmin ? computePoolBalance('DEVELOPER') : Promise.resolve(null),
    ]);
    const organizerIds = [...new Set(withdrawals
      .filter((item) => (item.beneficiaryType || 'ORGANIZER') === 'ORGANIZER')
      .map((item) => item.userId))];
    const organizers = isAdmin ? await computeOrganizerWallets(organizerIds) : null;
    res.json({
      withdrawals: withdrawals.map(serializeWithdrawal),
      balance,
      // Saldo pool global Pengda & Developer (hanya untuk admin/super admin).
      pools: isAdmin ? { pengda: pengdaPool, developer: developerPool } : null,
      // Dompet + rincian event per penyelenggara, dikunci dengan userId (admin saja).
      organizers,
    });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memuat data pencairan', detail: error.message });
  }
});

// Create a withdrawal request (penyelenggara/admin acting as organizer)
router.post('/admin/withdrawals', authenticate, canManageVoting, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    const bankName = String(req.body.bankName || '').trim();
    const accountNumber = String(req.body.accountNumber || '').trim();
    const accountHolder = String(req.body.accountHolder || '').trim();
    const note = String(req.body.note || '').trim();

    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Nominal pencairan tidak valid' });
    if (!bankName || !accountNumber || !accountHolder) {
      return res.status(400).json({ error: 'Nama bank, nomor rekening, dan atas nama wajib diisi' });
    }

    const { availableBalance } = await computeAvailableBalance(req.user.id);
    if (amount > availableBalance) {
      return res.status(400).json({ error: `Nominal melebihi saldo tersedia (${availableBalance})` });
    }

    const created = await prisma.withdrawalRequest.create({
      data: {
        userId: req.user.id,
        amount,
        bankName,
        accountNumber,
        accountHolder,
        note: note || null,
      },
      include: { user: { select: { name: true, email: true } } },
    });
    res.status(201).json({ message: 'Pengajuan pencairan dikirim', withdrawal: serializeWithdrawal(created) });
  } catch (error) {
    res.status(500).json({ error: 'Gagal mengajukan pencairan', detail: error.message });
  }
});

// Cancel own pending withdrawal request
router.delete('/admin/withdrawals/:id', authenticate, canManageVoting, async (req, res) => {
  try {
    const id = toId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID tidak valid' });
    const existing = await prisma.withdrawalRequest.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Pengajuan tidak ditemukan' });

    const isAdmin = isAdminRole(req.user.role);
    if (!isAdmin && existing.userId !== req.user.id) return res.status(403).json({ error: 'Tidak memiliki akses' });
    if (existing.status !== 'PENDING') return res.status(400).json({ error: 'Hanya pengajuan berstatus menunggu yang bisa dibatalkan' });

    await prisma.withdrawalRequest.delete({ where: { id } });
    res.json({ message: 'Pengajuan pencairan dibatalkan' });
  } catch (error) {
    res.status(500).json({ error: 'Gagal membatalkan pencairan', detail: error.message });
  }
});

// Update withdrawal status (ADMIN only): approve / reject / mark paid
router.patch('/admin/withdrawals/:id', authenticate, async (req, res) => {
  try {
    if (!isAdminRole(req.user?.role)) return res.status(403).json({ error: 'Hanya admin yang dapat memproses pencairan' });
    const id = toId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID tidak valid' });
    const status = String(req.body.status || '').toUpperCase();
    if (!['APPROVED', 'REJECTED', 'PAID'].includes(status)) {
      return res.status(400).json({ error: 'Status tidak valid' });
    }
    const existing = await prisma.withdrawalRequest.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Pengajuan tidak ditemukan' });

    let updated = await prisma.withdrawalRequest.update({
      where: { id },
      data: {
        status,
        adminNote: req.body.adminNote ? String(req.body.adminNote).trim() : existing.adminNote,
        processedById: req.user.id,
        processedAt: new Date(),
      },
      include: { user: { select: { name: true, email: true } } },
    });

    // Record the saldo akhir mutation once the money is actually transferred.
    if (status === 'PAID') {
      const balanceAfter = await computeRemainingBalance(existing.userId);
      updated = await prisma.withdrawalRequest.update({
        where: { id },
        data: { balanceAfter },
        include: { user: { select: { name: true, email: true } } },
      });
    }

    res.json({ message: 'Status pencairan diperbarui', withdrawal: serializeWithdrawal(updated) });
  } catch (error) {
    res.status(500).json({ error: 'Gagal memperbarui pencairan', detail: error.message });
  }
});

// Record a Pengda/Developer pool payout (SUPERADMIN/DEVELOPER only). Unlike the organizer
// flow, there is no request step: the super admin has already transferred the money and is
// only recording it, so the entry is created directly as PAID with the saldo akhir snapshot.
router.post('/admin/withdrawals/pool', authenticate, async (req, res) => {
  try {
    if (!isSuperRole(req.user?.role)) {
      return res.status(403).json({ error: 'Hanya super admin yang dapat mencatat penarikan Pengda/Developer' });
    }
    const beneficiaryType = String(req.body.beneficiaryType || '').toUpperCase();
    if (!['PENGDA', 'DEVELOPER'].includes(beneficiaryType)) {
      return res.status(400).json({ error: 'Jenis penerima tidak valid (PENGDA atau DEVELOPER)' });
    }
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Nominal penarikan tidak valid' });

    const bankName = String(req.body.bankName || '').trim();
    const accountNumber = String(req.body.accountNumber || '').trim();
    const accountHolder = String(req.body.accountHolder || '').trim();
    const note = String(req.body.note || '').trim();

    const { availableBalance } = await computePoolBalance(beneficiaryType);
    if (amount > availableBalance) {
      return res.status(400).json({ error: `Nominal melebihi saldo ${withdrawalBeneficiaryLabel[beneficiaryType]} tersedia (${availableBalance})` });
    }

    const created = await prisma.withdrawalRequest.create({
      data: {
        userId: req.user.id,
        beneficiaryType,
        amount,
        // Bank fields are optional for a recorded payout; keep a placeholder so the
        // NOT NULL columns stay satisfied and the record reads sensibly.
        bankName: bankName || '-',
        accountNumber: accountNumber || '-',
        accountHolder: accountHolder || withdrawalBeneficiaryLabel[beneficiaryType],
        note: note || null,
        status: 'PAID',
        adminNote: req.body.adminNote ? String(req.body.adminNote).trim() : null,
        processedById: req.user.id,
        processedAt: new Date(),
        balanceAfter: Math.max(0, availableBalance - amount),
      },
      include: { user: { select: { name: true, email: true } } },
    });
    res.status(201).json({ message: 'Penarikan dicatat', withdrawal: serializeWithdrawal(created) });
  } catch (error) {
    res.status(500).json({ error: 'Gagal mencatat penarikan', detail: error.message });
  }
});

module.exports = router;
