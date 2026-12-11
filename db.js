const { Pool } = require('pg');

// DATABASE_URL viene de Supabase (Configuración del proyecto → Database →
// Connection string → "URI"). Debe estar definida en el .env local Y en las
// variables de entorno de Render — así tu app local (para preparar/publicar
// posts) y la que corre en Render (para servir la galería pública) escriben
// y leen exactamente la misma base de datos.
if (!process.env.DATABASE_URL) {
  console.warn('⚠️  DATABASE_URL no está configurada en .env — no se podrá conectar a la base de datos.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Supabase (y la mayoría de hostings de Postgres) requieren SSL, pero con
  // un certificado que Node no siempre puede validar en la cadena por
  // defecto; esto acepta la conexión SSL sin bajar la seguridad de la
  // conexión en sí (los datos siguen viajando cifrados).
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('localhost')
    ? false
    : { rejectUnauthorized: false },
  // Por defecto, "pg" cierra cualquier conexión que lleve más de 10s sin
  // usarse (idleTimeoutMillis). Como aquí las peticiones las dispara una
  // persona haciendo clic (no un servidor con tráfico constante), casi
  // siempre pasan más de 10s entre una acción y la siguiente — así que la
  // conexión ya estaba cerrada y cada clic pagaba de nuevo el costo completo
  // de abrir conexión (TCP + TLS + login a Postgres) viajando hasta el
  // servidor de Supabase. Subimos ese tiempo a 10 minutos para que la(s)
  // conexión(es) se mantengan abiertas durante el uso normal del panel.
  idleTimeoutMillis: 10 * 60 * 1000,
  // Mantiene pocas conexiones abiertas listas (esta app la usa una sola
  // persona a la vez desde su PC, no hace falta un pool grande).
  max: 5,
  // Evita que routers/firewalls intermedios corten la conexión TCP por
  // "inactividad" antes de que nuestro propio idleTimeout la cierre.
  keepAlive: true
});

// Si una conexión ociosa del pool se cae igual (por ejemplo el propio
// Supabase la cierra desde su lado), que no tumbe el proceso completo: "pg"
// simplemente abrirá una nueva la próxima vez que se necesite.
pool.on('error', (err) => {
  console.error('⚠️  Error en una conexión inactiva del pool de Postgres:', err.message);
});

// Tablas cuyo id autonumérico se llama "id" y sirve de PRIMARY KEY — se usa
// para saber a cuáles conviene agregarles "RETURNING id" automáticamente en
// los INSERT (así el resto del código puede seguir leyendo
// `info.lastInsertRowid` exactamente como lo hacía con node:sqlite, sin
// tener que reescribir cada INSERT a mano).
const TABLES_WITH_SERIAL_ID = new Set(['accounts', 'posts', 'destinations', 'post_destinations']);

// Convierte los "?" de estilo SQLite a los "$1, $2, ..." que usa Postgres.
// No hay ningún "?" literal dentro de cadenas de texto en las consultas de
// este proyecto, así que un reemplazo simple y en orden es seguro.
function toPostgresPlaceholders(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function extractInsertTable(sql) {
  const match = sql.match(/insert\s+into\s+"?(\w+)"?/i);
  return match ? match[1].toLowerCase() : null;
}

// Objeto "de compatibilidad": imita la forma de node:sqlite (prepare().get/
// .all/.run), pero por dentro corre sobre Postgres y es asíncrono (por eso
// TODO el código que llama a la base de datos ahora necesita await —
// las consultas a un servidor remoto no pueden ser síncronas como lo eran
// con el archivo local).
function prepare(sql) {
  const pgSql = toPostgresPlaceholders(sql);
  const insertTable = extractInsertTable(sql);
  const needsReturningId = insertTable && TABLES_WITH_SERIAL_ID.has(insertTable) && !/returning/i.test(sql);
  const runSql = needsReturningId ? `${pgSql} RETURNING id` : pgSql;

  return {
    async get(...params) {
      const { rows } = await pool.query(pgSql, params);
      return rows[0];
    },
    async all(...params) {
      const { rows } = await pool.query(pgSql, params);
      return rows;
    },
    async run(...params) {
      const { rows, rowCount } = await pool.query(runSql, params);
      return {
        lastInsertRowid: needsReturningId && rows[0] ? rows[0].id : undefined,
        changes: rowCount
      };
    }
  };
}

async function exec(sql) {
  await pool.query(sql);
}

// --- Creación de tablas (equivalente a lo que antes hacía db.exec(...) al
// arrancar, adaptado a la sintaxis de Postgres: SERIAL en vez de INTEGER
// AUTOINCREMENT, NOW() en vez de datetime('now')) ---
async function ensureSchema() {
  await exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id SERIAL PRIMARY KEY,
      platform TEXT NOT NULL,
      name TEXT NOT NULL,
      external_id TEXT NOT NULL,
      access_token TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY,
      caption TEXT,
      image_url TEXT,
      link_url TEXT,
      phone TEXT,
      price TEXT,
      account_ids TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      result TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      published_at TIMESTAMPTZ,
      category TEXT NOT NULL DEFAULT 'general'
    );

    -- Destinos manuales guardados una sola vez: grupos de Facebook, Revolico, u otros
    -- sitios donde no existe (o no se tiene) una API de publicación automática.
    CREATE TABLE IF NOT EXISTS destinations (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'grupo_facebook',
      webhook_url TEXT,
      folder TEXT NOT NULL DEFAULT 'General',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    -- Checklist de publicación por publicación: una fila por cada cuenta automática
    -- o destino manual elegido para esa publicación en concreto.
    CREATE TABLE IF NOT EXISTS post_destinations (
      id SERIAL PRIMARY KEY,
      post_id INTEGER NOT NULL,
      kind TEXT NOT NULL, -- 'account' (automático vía API) | 'manual' (checklist)
      account_id INTEGER,
      destination_id INTEGER,
      label TEXT NOT NULL,
      url TEXT,
      status TEXT NOT NULL DEFAULT 'pending', -- pending | done | published | failed
      checked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_platform_external_id
    ON accounts (platform, external_id);
  `);

  // Migración para instalaciones ya existentes: si la tabla "destinations" se
  // creó antes de que existiera el concepto de carpetas, esta columna no
  // estará ahí todavía. "IF NOT EXISTS" hace que sea seguro correrlo siempre,
  // sin duplicar ni afectar los datos ya guardados.
  await exec(`ALTER TABLE destinations ADD COLUMN IF NOT EXISTS folder TEXT NOT NULL DEFAULT 'General';`);
  await exec(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS phone TEXT;`);

  // Configuración por defecto: publicación semi-automática al marcar un destino
  // manual desactivada hasta que el usuario la active a propósito.
  const existingSetting = await prepare("SELECT value FROM settings WHERE key = 'auto_publish_on_check'").get();
  if (!existingSetting) {
    await prepare("INSERT INTO settings (key, value) VALUES ('auto_publish_on_check', '0')").run();
  }

  // Configuración por defecto: la ventana de Chrome sale maximizada al terminar
  // de preparar una publicación, hasta que el usuario elija otro modo (pantalla
  // completa o miniatura) en el panel.
  const existingWindowMode = await prepare("SELECT value FROM settings WHERE key = 'browser_window_mode'").get();
  if (!existingWindowMode) {
    await prepare("INSERT INTO settings (key, value) VALUES ('browser_window_mode', 'normal')").run();
  }
}

// Promesa única que todo el resto del código espera antes de su PRIMERA
// consulta (ver más abajo): garantiza que las tablas ya existen sin tener
// que coordinar esto a mano desde server.js.
const ready = ensureSchema().catch(err => {
  console.error('❌ No se pudo preparar la base de datos:', err.message);
  process.exit(1);
});

let readyDone = false;
ready.then(() => { readyDone = true; }).catch(() => {});

module.exports = {
  ready,
  prepare(sql) {
    const stmt = prepare(sql);
    // Cada método espera a que el esquema esté listo antes de correr la
    // consulta de verdad. Es un solo "await" extra (ya resuelto casi
    // siempre) que evita condiciones de carrera en el primer arranque.
    return {
      get: async (...params) => { if (!readyDone) await ready; return stmt.get(...params); },
      all: async (...params) => { if (!readyDone) await ready; return stmt.all(...params); },
      run: async (...params) => { if (!readyDone) await ready; return stmt.run(...params); }
    };
  },
  exec
};
