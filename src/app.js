// Font kartu berbagi harus terpasang sebelum sharp menggambar teks pertama.
require('./lib/fontKartu');
const express = require('express');
const cors = require('cors');
const path = require('path');
const imageOptimizer = require('./middleware/imageOptimizer.middleware');

const authRoutes = require('./routes/auth.routes');
const pengcabRoutes = require('./routes/pengcab.routes');
const rekomendasiRoutes = require('./routes/rekomendasi.routes');
const kejurdaRoutes = require('./routes/kejurda.routes');
const pendaftaranRoutes = require('./routes/pendaftaran.routes');
const dashboardRoutes = require('./routes/dashboard.routes');
const pengcabPanelRoutes = require('./routes/pengcabPanel.routes');
const adminUserRoutes = require('./routes/adminUser.routes');
const kategoriEventRoutes = require('./routes/kategoriEvent.routes');
const landingConfigRoutes = require('./routes/landingConfig.routes');
const formatDokumenRoutes = require('./routes/formatDokumen.routes');
const siteConfigRoutes = require('./routes/siteConfig.routes');
const simpaskorRoutes = require('./routes/simpaskor.routes');
const apiKeyRoutes = require('./routes/apiKey.routes');
const externalRoutes = require('./routes/external.routes');
const votingRoutes = require('./routes/voting.routes');
const ttsRoutes = require('./routes/tts.routes');
const shareRoutes = require('./routes/share.routes');
const monitoringRoutes = require('./routes/monitoring.routes');
const paymentRoutes = require('./routes/payment.routes');
const rankingRoutes = require('./routes/ranking.routes');
const superadminUserRoutes = require('./routes/superadminUser.routes');
const adminFeeRoutes = require('./routes/adminFee.routes');
const ticketRoutes = require('./routes/ticket.routes');
const saldoRoutes = require('./routes/saldo.routes');
const { startPendingTicketSweeper } = require('./lib/pendingTicketSweeper');

const app = express();

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Sajikan WebP teroptimasi on-the-fly (cache di disk); fallback ke file asli.
app.use('/uploads', imageOptimizer);
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

// Routes
app.use('/api', require('./lib/forbasiBerkasTtd').middlewareJsonPb);
app.use('/api/forbasi-berkas', require('./routes/forbasiBerkas.routes'));
app.use('/api/auth', authRoutes);
app.use('/api/pengcab', pengcabRoutes);
app.use('/api/rekomendasi', rekomendasiRoutes);
app.use('/api/kejurda', kejurdaRoutes);
app.use('/api/pendaftaran', pendaftaranRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/pengcab-panel', pengcabPanelRoutes);
app.use('/api/admin-users', adminUserRoutes);
app.use('/api/kategori-event', kategoriEventRoutes);
app.use('/api/landing', landingConfigRoutes);
app.use('/api/format-dokumen', formatDokumenRoutes);
app.use('/api/site-config', siteConfigRoutes);
app.use('/api/simpaskor', simpaskorRoutes);
app.use('/api/api-keys', apiKeyRoutes);
app.use('/api/external', externalRoutes);
app.use('/api/voting', votingRoutes);
// Narasi popup live arena voting (Edge Read Aloud, id-ID).
app.use('/api/tts', ttsRoutes);
// Halaman berbagi ber-Open Graph untuk arena voting (perayap WA/FB tidak
// menjalankan JavaScript). Di bawah /api supaya ikut blok nginx /api/ yang
// sudah ada — deploy lewat webhook tidak mengubah konfigurasi nginx.
app.use('/api/s', shareRoutes);
app.use('/api/monitoring', monitoringRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/ranking', rankingRoutes);
app.use('/api/superadmin-users', superadminUserRoutes);
app.use('/api/admin-fee', adminFeeRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/saldo', saldoRoutes);

// Kuota tiket dipesan sejak pesanan dibuat, jadi pesanan yang pembelinya pergi
// begitu saja harus dihanguskan agar kursinya kembali ke kolam. Webhook Midtrans
// menutup sebagian besar kasus; penyapu ini jaring pengaman untuk notifikasi yang
// tidak pernah sampai.
startPendingTicketSweeper();

// Health check
app.get('/api/health', async (req, res) => {
  try {
    const prisma = require('./lib/prisma');
    // Quick DB check
    const result = await prisma.$queryRaw`SELECT 1 as ok`;
    const migrations = await prisma.$queryRaw`SELECT migration_name FROM _prisma_migrations ORDER BY finished_at DESC LIMIT 3`;
    res.json({
      success: true,
      message: 'Server is running',
      timestamp: new Date().toISOString(),
      db: 'connected',
      latestMigrations: migrations.map(m => m.migration_name)
    });
  } catch (err) {
    res.json({
      success: true,
      message: 'Server is running',
      timestamp: new Date().toISOString(),
      db: 'error',
      dbError: err.message
    });
  }
});

// Error handling
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Internal Server Error', message: err.message });
});

module.exports = app;
