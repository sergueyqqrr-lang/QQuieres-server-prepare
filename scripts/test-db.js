// Prueba rápida y aislada de la conexión a la base de datos.
// Uso: node scripts/test-db.js
// (necesita que DATABASE_URL esté definida en tu .env, y haber corrido antes "npm install")
require('dotenv').config();
const db = require('../db');

(async () => {
  try {
    console.log('Conectando y creando tablas (si no existen)...');
    await db.ready;
    console.log('✅ Conexión y esquema OK.');

    console.log('Probando INSERT + SELECT en "settings"...');
    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('_test_key', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run('hola-' + Date.now());
    const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get('_test_key');
    console.log('✅ Leído de vuelta:', row.value);

    console.log('Probando INSERT con RETURNING id en "destinations"...');
    const info = await db.prepare(
      'INSERT INTO destinations (name, url, platform) VALUES (?, ?, ?)'
    ).run('Destino de prueba', 'https://ejemplo.com', 'otro');
    console.log('✅ Insertado con id:', info.lastInsertRowid);

    console.log('Limpiando datos de prueba...');
    await db.prepare('DELETE FROM destinations WHERE id = ?').run(info.lastInsertRowid);
    await db.prepare("DELETE FROM settings WHERE key = '_test_key'").run();

    console.log('\n🎉 Todo funcionó correctamente. La base de datos está lista para usarse.');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Algo falló:', err.message);
    process.exit(1);
  }
})();
