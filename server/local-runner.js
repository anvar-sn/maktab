/**
 * Lokal ishga tushirgich: Ichki WASM PostgreSQL (PGlite) + Maktab Qo'ng'irog'i serveri.
 * Windows Administrator huquqi, Docker yoki alohida PostgreSQL o'rnatish talab qilinmaydi!
 */
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '.env') });

const PG_DATA_DIR = path.join(__dirname, 'pgdata');
const PG_PORT = 5432;

async function main() {
  const { PGlite } = await import('@electric-sql/pglite');
  const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');

  console.log('🐘 Lokal PostgreSQL (PGlite) ishga tushirilmoqda...');
  const db = new PGlite(PG_DATA_DIR);
  await db.waitReady;

  const pgServer = new PGLiteSocketServer({
    db,
    port: PG_PORT,
    host: '127.0.0.1',
  });
  await pgServer.start();
  console.log(`✅ Lokal PostgreSQL tayyor: 127.0.0.1:${PG_PORT} (saqlash joyi: ${PG_DATA_DIR})`);

  const cleanup = async () => {
    console.log('\n🛑 Server va lokal PostgreSQL to\'xtatilmoqda...');
    try {
      await pgServer.stop();
      await db.close();
    } catch (e) {}
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  // Asosiy Express + WebSocket + Migratsiya serverini ishga tushiramiz
  require('./server.js');
}

main().catch((err) => {
  console.error('❌ Lokal ishga tushirishda xatolik:', err);
  process.exit(1);
});
