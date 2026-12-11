const express = require('express');
const router = express.Router();
const fetch = require('node-fetch');
const db = require('../db');
const { publishToAccount } = require('../services/metaGraph');
const { CATEGORIES, resolveCategory } = require('../services/categorizer');
const { prepareGroupPost, fillGroupPost, listChromeProfiles, importChromeSession, setWindowTopmostWindows, unpinCurrentWindow, waitForPostSubmitted,
  isServerMode, startRemoteLogin, remoteLoginState, remoteLoginScreenshot, remoteLoginClick, remoteLoginType,
  remoteLoginKey, remoteLoginScroll, closeRemoteLogin, importFacebookCookies } = require('../services/browserPublisher');

// "Eliminar" en la Cola de publicaciones NO debe borrar la publicación de
// verdad (eso también la haría desaparecer de la galería pública, que lee de
// esta misma tabla) — solo debe ocultarla de la cola. Se guarda con una
// columna aparte en vez de un borrado real. Se crea sola si todavía no
// existe (mismo criterio que el resto de la app: nada de migraciones
// manuales, la columna se agrega la primera vez que hace falta).
db.prepare('ALTER TABLE posts ADD COLUMN IF NOT EXISTS hidden_from_queue BOOLEAN DEFAULT FALSE')
  .run()
  .then(() => console.log('✅ Columna hidden_from_queue lista.'))
  .catch(err => console.error('❌ No se pudo preparar la columna hidden_from_queue:', err.message));

// Lo mismo, pero para poder borrar fotos de la GALERÍA desde el panel (con
// sesión iniciada) sin afectar la cola. La página pública galeria.html no
// tiene ni tendrá botón de borrar — esa opción solo existe aquí dentro,
// donde hace falta haber iniciado sesión para llegar.
db.prepare('ALTER TABLE posts ADD COLUMN IF NOT EXISTS hidden_from_gallery BOOLEAN DEFAULT FALSE')
  .run()
  .then(() => console.log('✅ Columna hidden_from_gallery lista.'))
  .catch(err => console.error('❌ No se pudo preparar la columna hidden_from_gallery:', err.message));

db.prepare('ALTER TABLE posts ADD COLUMN IF NOT EXISTS price TEXT')
  .run()
  .then(() => console.log('✅ Columna price lista.'))
  .catch(err => console.error('❌ No se pudo preparar la columna price:', err.message));

db.prepare("ALTER TABLE posts ADD COLUMN IF NOT EXISTS availability TEXT DEFAULT 'disponible'")
  .run()
  .then(() => console.log('✅ Columna availability lista.'))
  .catch(err => console.error('❌ No se pudo preparar availability:', err.message));


// Carpeta para organizar publicaciones en la Cola (mismo concepto que ya
// existe para los destinos manuales, aplicado ahora a las publicaciones).
db.prepare("ALTER TABLE posts ADD COLUMN IF NOT EXISTS folder TEXT DEFAULT 'General'")
  .run()
  .then(() => console.log('✅ Columna folder (publicaciones) lista.'))
  .catch(err => console.error('❌ No se pudo preparar la columna folder de publicaciones:', err.message));

// Arma el texto final que se escribe/pega en la publicación, agregando el
// teléfono (si se guardó uno) como una línea aparte al final del texto —
// igual que el enlace de la galería se agrega por separado, no mezclado con
// la descripción.
function captionWithPhone(post, options = {}) {
  const includeLink = options.includeLink !== false;

  // --- Extraer piezas desde campos y desde el texto guardado ---
  let price = post.price != null ? String(post.price).trim() : '';
  let phone = post.phone != null ? String(post.phone).trim() : '';
  let link = post.link_url != null ? String(post.link_url).trim() : '';
  let raw = post.caption != null ? String(post.caption).trim() : '';

  const priceMatch = raw.match(/(?:💰\s*)?Precio:\s*([^\n]+)/i);
  if (!price && priceMatch) price = priceMatch[1].trim();
  raw = raw.replace(/(?:^|\n)\s*(?:💰\s*)?Precio:\s*[^\n]*/gi, '\n');

  const phoneMatch = raw.match(/📞\s*([^\n]+)/);
  if (!phone && phoneMatch) phone = phoneMatch[1].trim();
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    raw = raw.split('\n').filter((line) => {
      if (/📞/.test(line)) return false;
      const d = line.replace(/\D/g, '');
      if (digits && d && d === digits) return false;
      return true;
    }).join('\n');
  }

  const foundLinks = [];
  raw = raw.split('\n').filter((line) => {
    const t = line.trim();
    if (/^https?:\/\/\S+/i.test(t)) {
      // solo la URL (por si hay texto pegado)
      const only = t.match(/https?:\/\/\S+/i);
      if (only) foundLinks.push(only[0]);
      return false;
    }
    return true;
  }).join('\n');
  if (!link && foundLinks[0]) link = foundLinks[0];
  const extraLinks = foundLinks.filter((u) => u !== link);

  const desc = raw.replace(/\n{3,}/g, '\n\n').trim();

  // ORDEN OBLIGATORIO EN FACEBOOK:
  // 1 precio  2 teléfono  3 enlace  4 descripción
  const parts = [];
  if (price) parts.push('Precio: ' + price);
  if (phone) parts.push('📞 ' + phone);
  if (includeLink) {
    if (link) parts.push(link);
    extraLinks.forEach((u) => { if (u && u !== link) parts.push(u); });
  }
  if (desc) parts.push(desc);
  return parts.join('\n\n');
}

async function insertDestinationRowsBulk(rows) {
  const valuesSql = rows.map(() => `(?, ?, ?, ?, ?, ?, 'pending')`).join(', ');
  const sql = `
    INSERT INTO post_destinations (post_id, kind, account_id, destination_id, label, url, status)
    VALUES ${valuesSql}
  `;
  const flatParams = rows.flat();
  await db.prepare(sql).run(...flatParams);
}

router.get('/', async (req, res) => {
  try {
    // No se listan las que se "eliminaron" de la cola (hidden_from_queue):
    // siguen existiendo de verdad (la galería pública las sigue mostrando),
    // solo se sacan de esta vista.
    const posts = await db.prepare(
      "SELECT * FROM posts WHERE hidden_from_queue IS NOT TRUE ORDER BY scheduled_at DESC"
    ).all();
    res.json(posts.map(p => ({ ...p, account_ids: JSON.parse(p.account_ids) })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Lista de categorías disponibles (usada por el selector del composer y los filtros de la galería)
router.get('/meta/categories', (req, res) => {
  res.json(CATEGORIES.map(({ id, label, emoji }) => ({ id, label, emoji })));
});

// Crea una o varias publicaciones (lote).
// Body: { posts: [ {caption, image_url, link_url, account_ids, destination_ids, scheduled_at, category} ] }
// account_ids: cuentas conectadas (Página/Instagram) que se publican solas vía API.
// destination_ids: destinos manuales guardados (grupos de Facebook, Revolico, otros) que
// entran en la checklist de "marcar cuando ya publiqué ahí".
// La categoría es opcional: si no se envía (o se envía "auto"), se detecta automáticamente
// analizando el texto de la publicación.
router.post('/', async (req, res) => {
  try {
    const items = Array.isArray(req.body.posts) ? req.body.posts : [req.body];
    const stmt = db.prepare(`
      INSERT INTO posts (caption, image_url, link_url, phone, price, availability, account_ids, scheduled_at, status, category)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `);

    // Si alguna publicación pidió "usar enlace de mi galería" (marcador
    // '__GALLERY__' que manda el panel), hace falta la dirección base de la
    // galería para poder armar, más abajo, el enlace directo a CADA foto en
    // particular. Se resuelve una sola vez, no en cada vuelta del ciclo.
    let galleryBase = null;
    if (items.some(it => it.link_url === '__GALLERY__')) {
      const row = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_url'").get();
      galleryBase = (row && row.value) || `${req.protocol}://${req.get('host')}/galeria.html`;
    }

    const created = [];
    for (const item of items) {
      const { caption, image_url, link_url, phone, price, availability, account_ids, destination_ids, scheduled_at, category } = item;
      const hasAccounts = Array.isArray(account_ids) && account_ids.length > 0;
      const hasManualDestinations = Array.isArray(destination_ids) && destination_ids.length > 0;
      if (!hasAccounts && !hasManualDestinations) {
        return res.status(400).json({ error: 'Elige al menos una cuenta o un destino manual' });
      }
      if (!scheduled_at) {
        return res.status(400).json({ error: 'Cada publicación necesita scheduled_at (fecha/hora ISO)' });
      }
      const finalCategory = resolveCategory(category, caption);
      const usesGalleryLink = link_url === '__GALLERY__';
      const priceText = (price != null && String(price).trim()) ? String(price).trim() : '';
      // Guardar solo la descripción; precio y teléfono se añaden al publicar/copiar
      // en el orden: precio → teléfono → enlace → descripción.
      let captionFinal = (caption || '').trim().replace(/^\s*(?:💰\s*)?Precio:\s*.+$/gim, '').trim();
      let info;
      try {
        info = await stmt.run(
          captionFinal,
          image_url || null,
          usesGalleryLink ? null : (link_url || null),
          phone || null,
          priceText || null,
          (availability === 'vendido' ? 'vendido' : 'disponible'),
          JSON.stringify(hasAccounts ? account_ids : []),
          scheduled_at,
          finalCategory
        );
      } catch (insertErr) {
        // Si la columna price aún no existe en Postgres, guardar sin ella.
        const msg = String(insertErr && insertErr.message || insertErr);
        if (msg.toLowerCase().includes('price')) {
          console.warn('⚠️  INSERT con price falló, reintentando sin columna price:', msg);
          info = await db.prepare(`
            INSERT INTO posts (caption, image_url, link_url, phone, account_ids, scheduled_at, status, category)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
          `).run(
            captionFinal,
            image_url || null,
            usesGalleryLink ? null : (link_url || null),
            phone || null,
            JSON.stringify(hasAccounts ? account_ids : []),
            scheduled_at,
            finalCategory
          );
        } else {
          throw insertErr;
        }
      }
      const postId = info.lastInsertRowid;
      created.push(postId);

      // El enlace a "esta foto en particular" de la galería solo se puede
      // armar una vez que la publicación YA tiene su id (no antes) — por eso
      // se actualiza aparte, justo después de crearla, en vez de meterlo en
      // el INSERT de arriba.
      if (usesGalleryLink) {
        const directLink = `${galleryBase}?post=${postId}`;
        await db.prepare('UPDATE posts SET link_url = ? WHERE id = ?').run(directLink, postId);
      }

      // Trae TODAS las cuentas y destinos de una vez (una consulta cada uno)
      // en vez de una consulta por cada id — antes, elegir 5 cuentas y 5
      // grupos significaba 10 viajes de ida y vuelta a Supabase solo para
      // esta parte.
      const [accountRows, destRows] = await Promise.all([
        hasAccounts
          ? db.prepare('SELECT * FROM accounts WHERE id = ANY(?::int[])').all(account_ids)
          : Promise.resolve([]),
        hasManualDestinations
          ? db.prepare('SELECT * FROM destinations WHERE id = ANY(?::int[])').all(destination_ids)
          : Promise.resolve([])
      ]);
      const accountsById = new Map(accountRows.map(a => [a.id, a]));
      const destsById = new Map(destRows.map(d => [d.id, d]));

      // Arma todas las filas de la checklist (cuentas + destinos manuales)
      // y las inserta en una sola consulta con múltiples VALUES, en vez de
      // una consulta INSERT por fila.
      const destRowsToInsert = [];
      if (hasAccounts) {
        for (const accId of account_ids) {
          const account = accountsById.get(accId);
          destRowsToInsert.push([postId, 'account', accId, null, account ? account.name : 'Cuenta eliminada', null]);
        }
      }
      if (hasManualDestinations) {
        for (const destId of destination_ids) {
          const dest = destsById.get(destId);
          if (!dest) continue;
          destRowsToInsert.push([postId, 'manual', null, destId, dest.name, dest.url]);
        }
      }
      if (destRowsToInsert.length > 0) {
        await insertDestinationRowsBulk(destRowsToInsert);
      }
    }

    res.status(201).json({ created_ids: created });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Candado en memoria: ids de post_destinations que se están preparando en
// este mismo instante. Sin esto, si la cadena automática y el botón manual
// "Saltar al siguiente" deciden casi al mismo tiempo que el mismo grupo es
// "el siguiente pendiente" (los dos lo consultan ANTES de que el primero
// termine y lo marque como ya no pendiente), los dos lo preparaban a la vez
// — uno en pestaña nueva, otro reutilizando la vieja. El candado de
// withPrepareLock (en browserPublisher.js) evita que compitan por el
// portapapeles al mismo tiempo, pero no evita que ambos decidan preparar el
// MISMO grupo uno detrás del otro; este candado sí lo evita.
const inFlightPrep = new Set();

router.delete('/:id', async (req, res) => {
  try {
    // Ya no se borra la fila de verdad: eso también la hacía desaparecer de
    // la galería pública (lee de esta misma tabla). Solo se marca como
    // oculta de la cola; la publicación (y su foto en la galería) sigue
    // existiendo igual que antes.
    console.log(`🗑️  [DELETE /api/posts/${req.params.id}] ocultando de la cola (no se borra la fila)...`);
    const result = await db.prepare('UPDATE posts SET hidden_from_queue = TRUE WHERE id = ?').run(req.params.id);
    console.log(`🗑️  [DELETE /api/posts/${req.params.id}] filas afectadas:`, result && (result.rowCount ?? result.changes ?? result));
    res.status(204).end();
  } catch (err) {
    console.error(`❌ [DELETE /api/posts/${req.params.id}] falló:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// Guardar en qué carpeta se organiza una publicación de la Cola (solo
// organiza la vista de la cola; no tiene relación con la carpeta de los
// destinos manuales, aunque el concepto es el mismo).
router.patch('/:id/folder', async (req, res) => {
  try {
    const folder = (req.body.folder || '').trim() || 'General';
    await db.prepare('UPDATE posts SET folder = ? WHERE id = ?').run(folder, req.params.id);
    res.json({ id: Number(req.params.id), folder });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Borrar (ocultar) una foto de la GALERÍA. A propósito es una ruta aparte de
// la de arriba: borrar de la cola y borrar de la galería son decisiones
// independientes — puedes sacar algo de la cola y dejarlo en la galería (ya
// lo hace la de arriba), o dejarlo en la cola y sacarlo solo de la galería
// (esta). Esta ruta vive detrás del login del panel igual que el resto de
// /api/posts — la página pública galeria.html nunca llama a esto.
router.delete('/:id/gallery', async (req, res) => {
  try {
    console.log(`🖼️  [DELETE /api/posts/${req.params.id}/gallery] ocultando de la galería...`);
    const result = await db.prepare('UPDATE posts SET hidden_from_gallery = TRUE WHERE id = ?').run(req.params.id);
    console.log(`🖼️  [DELETE /api/posts/${req.params.id}/gallery] filas afectadas:`, result && (result.rowCount ?? result.changes ?? result));
    res.status(204).end();
  } catch (err) {
    console.error(`❌ [DELETE /api/posts/${req.params.id}/gallery] falló:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// Publica de inmediato, ignorando el horario programado
router.post('/:id/publish-now', async (req, res) => {
  try {
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').get(req.params.id);
    if (!post) return res.status(404).json({ error: 'No encontrado' });

    const result = await publishPost(post);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Función compartida con el scheduler
async function publishPost(post) {
  const accountIds = JSON.parse(post.account_ids || '[]');
  const accounts = accountIds.length > 0
    ? await db.prepare('SELECT * FROM accounts WHERE id = ANY(?::int[])').all(accountIds)
    : [];

  const results = {};
  let anyError = false;

  // Si no hay cuentas automáticas (solo grupos manuales), no marcar como publicada.
  // Los grupos se marcan cuando tú los publicas / los das por hechos en el navegador.
  if (accounts.length === 0) {
    return { status: 'pending', results: { note: 'Solo destinos manuales; se publican desde el navegador' } };
  }

  for (const account of accounts) {
    try {
      const data = await publishToAccount(account, {
        caption: captionWithPhone(post, { includeLink: true }),
        imageUrl: post.image_url,
        linkUrl: null
      });
      results[account.id] = { ok: true, name: account.name, data };
      await db.prepare(`UPDATE post_destinations SET status = 'published', checked_at = NOW()
                  WHERE post_id = ? AND kind = 'account' AND account_id = ?`).run(post.id, account.id);
    } catch (err) {
      anyError = true;
      results[account.id] = { ok: false, name: account.name, error: err.message };
      await db.prepare(`UPDATE post_destinations SET status = 'failed', checked_at = NOW()
                  WHERE post_id = ? AND kind = 'account' AND account_id = ?`).run(post.id, account.id);
    }
  }

  await db.prepare(`UPDATE posts SET status = ?, result = ?, published_at = NOW() WHERE id = ?`)
    .run(anyError ? 'failed' : 'published', JSON.stringify(results), post.id);

  return { status: anyError ? 'failed' : 'published', results };
}

// Checklist completo de una publicación: cuentas automáticas + destinos manuales,
// junto con el texto listo para copiar y el enlace de cada destino manual.
router.get('/:id/destinations', async (req, res) => {
  try {
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').get(req.params.id);
    if (!post) return res.status(404).json({ error: 'No encontrado' });

    const rows = await db.prepare(`
      SELECT pd.*, d.platform AS destination_platform, d.webhook_url AS destination_webhook_url
      FROM post_destinations pd
      LEFT JOIN destinations d ON d.id = pd.destination_id
      WHERE pd.post_id = ?
      ORDER BY pd.kind DESC, pd.id ASC
    `).all(post.id);

    const copyText = captionWithPhone(post, { includeLink: true });

    const items = [];
    for (const r of rows) {
      const hasWebhook = r.kind === 'manual' && !!r.destination_webhook_url;
      items.push({
        id: r.id,
        kind: r.kind,
        label: r.label,
        url: r.url,
        status: r.status,
        checked_at: r.checked_at,
        platform: r.destination_platform || null,
        has_webhook: hasWebhook
      });
    }

    res.json({ post_id: post.id, copy_text: copyText, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Agrega uno o más destinos manuales (grupos guardados en "Destinos
// manuales") a una publicación que ya existe, sin tener que crearla de
// nuevo. Quedan como "pending", igual que si se hubieran elegido al crear
// la publicación.
router.post('/:id/destinations', async (req, res) => {
  try {
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').get(req.params.id);
    if (!post) return res.status(404).json({ error: 'No encontrado' });

    const destinationIds = Array.isArray(req.body.destination_ids) ? req.body.destination_ids : [];
    if (destinationIds.length === 0) {
      return res.status(400).json({ error: 'Elige al menos un grupo para agregar' });
    }

    // Evita agregar un grupo que esta publicación ya tiene (duplicaría la
    // fila y confundiría el checklist).
    const existing = await db.prepare(
      'SELECT destination_id FROM post_destinations WHERE post_id = ? AND kind = \'manual\''
    ).all(post.id);
    const alreadyLinked = new Set(existing.map(r => r.destination_id));
    const newIds = destinationIds.filter(id => !alreadyLinked.has(id));
    if (newIds.length === 0) {
      return res.status(400).json({ error: 'Esos grupos ya estaban agregados a esta publicación' });
    }

    const destRows = await db.prepare('SELECT * FROM destinations WHERE id = ANY(?::int[])').all(newIds);
    const rowsToInsert = destRows.map(d => [post.id, 'manual', null, d.id, d.name, d.url]);
    if (rowsToInsert.length > 0) {
      await insertDestinationRowsBulk(rowsToInsert);
    }

    res.status(201).json({ added: rowsToInsert.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Quita un destino manual de una publicación ya guardada (por ejemplo, si
// se agregó por error o ya no se quiere publicar ahí). Solo aplica a
// destinos manuales — las cuentas conectadas por API no se manejan aquí.
router.delete('/:id/destinations/:pdId', async (req, res) => {
  try {
    const pd = await db.prepare(
      'SELECT * FROM post_destinations WHERE id = ? AND post_id = ? AND kind = \'manual\''
    ).get(req.params.pdId, req.params.id);
    if (!pd) return res.status(404).json({ error: 'No encontrado' });

    await db.prepare('DELETE FROM post_destinations WHERE id = ?').run(pd.id);
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Marca (o desmarca) un destino manual como "ya publicado ahí".
// Si el destino tiene un webhook configurado y la opción global "auto_publish_on_check"
// está activada, se intenta disparar la publicación automática (semi-automático) al marcarlo.
// Marca un destino manual como completado (webhook automático si aplica) y
// devuelve el estado final. La usan tanto el checkbox manual del checklist
// como la cadena automática que avanza sola al detectar que se publicó.
async function finalizeDestination(post, pd) {
  let finalStatus = 'done';
  let webhookResult = null;

  const autoSetting = await db.prepare("SELECT value FROM settings WHERE key = 'auto_publish_on_check'").get();
  const autoEnabled = autoSetting && autoSetting.value === '1';

  if (pd.kind === 'manual' && autoEnabled && pd.destination_id) {
    const dest = await db.prepare('SELECT * FROM destinations WHERE id = ?').get(pd.destination_id);
    if (dest && dest.webhook_url) {
      try {
        const resp = await fetch(dest.webhook_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            destination: dest.name,
            destination_url: dest.url,
            caption: post.caption,
            image_url: post.image_url,
            link_url: post.link_url
          })
        });
        finalStatus = resp.ok ? 'published' : 'failed';
        webhookResult = { ok: resp.ok, status: resp.status };
      } catch (err) {
        finalStatus = 'failed';
        webhookResult = { ok: false, error: err.message };
      }
    }
  }

  await db.prepare(`UPDATE post_destinations SET status = ?, checked_at = NOW() WHERE id = ?`)
    .run(finalStatus, pd.id);

  // Si AL MENOS un destino quedó hecho/publicado, la foto debe aparecer en la
  // galería (y el enlace ?post= abrir esa imagen). Antes se esperaba a que
  // TODOS los grupos dejaran de estar pendientes: si publicabas en uno y
  // cancelabas en otro, el post nunca pasaba a "published" y el enlace
  // abría la galería general.
  if (finalStatus === 'done' || finalStatus === 'published') {
    await db.prepare(`
      UPDATE posts SET status = 'published', published_at = COALESCE(published_at, NOW()) WHERE id = ?
    `).run(post.id);
  } else {
    // Por si este destino falló pero otro ya estaba hecho
    const doneRow = await db.prepare(`
      SELECT COUNT(*) AS c FROM post_destinations
      WHERE post_id = ? AND status IN ('done', 'published')
    `).get(post.id);
    const doneCount = Number(doneRow && (doneRow.c ?? doneRow.count) || 0);
    if (doneCount > 0) {
      await db.prepare(`
        UPDATE posts SET status = 'published', published_at = COALESCE(published_at, NOW()) WHERE id = ?
      `).run(post.id);
    }
  }

  return { id: pd.id, status: finalStatus, webhook: webhookResult };
}

// Cadena automática: vigila (en segundo plano, sin bloquear ninguna
// petición HTTP) la ventana que se acaba de preparar. En cuanto detecta que
// el usuario le dio clic a "Publicar" dentro de Facebook, marca ese destino
// como hecho y prepara solo el siguiente grupo pendiente, repitiendo el
// ciclo. Si el usuario cierra la pestaña o se agota el tiempo de espera sin
// publicar, la cadena simplemente se detiene ahí sin marcar nada como hecho.
async function autoAdvanceChain(postId, pdId, page, hasDialog, windowMode, pinTopmost) {
  const published = await waitForPostSubmitted(page, hasDialog).catch((err) => {
    console.warn('waitForPostSubmitted error:', err && err.message);
    return false;
  });
  if (!published) {
    console.log(`ℹ️  Cadena post=${postId} dest=${pdId}: no se detectó clic en Publicar (canceló o Facebook cambió la petición).`);
    return;
  }
  console.log(`✅ Cadena post=${postId} dest=${pdId}: publicación detectada en Facebook`);

  const post = await db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  const pd = await db.prepare('SELECT * FROM post_destinations WHERE id = ?').get(pdId);
  if (!post || !pd) return;
  // Si ya estaba marcado, igual asegurar status published en el post (galería)
  if (pd.status !== 'pending') {
    try {
      await db.prepare(`
        UPDATE posts SET status = 'published', published_at = COALESCE(published_at, NOW()) WHERE id = ?
      `).run(postId);
    } catch (e) {
      console.error('No se pudo forzar published:', e.message);
    }
    return;
  }

  try {
    await finalizeDestination(post, pd);
    console.log(`✅ Destino ${pdId} marcado y post ${postId} → published (galería)`);
  } catch (err) {
    console.error('No se pudo marcar el destino como publicado automáticamente:', err.message);
  }

  const next = await db.prepare(`
    SELECT pd.* FROM post_destinations pd
    LEFT JOIN destinations d ON d.id = pd.destination_id
    WHERE pd.post_id = ? AND pd.kind = 'manual' AND d.platform = 'grupo_facebook' AND pd.status = 'pending'
    ORDER BY pd.id ASC LIMIT 1
  `).get(postId);
  if (!next) {
    // Ya no quedan más grupos pendientes en esta cadena y la publicación ya
    // se confirmó (waitForPostSubmitted lo detectó arriba), así que no hay
    // motivo para dejar la pestaña abierta consumiendo memoria/CPU. Se cierra
    // sola para que la siguiente publicación que prepares cargue más rápido,
    // sin competir por recursos con pestañas ya terminadas.
    await page.close().catch(() => {});
    return;
  }

  // Si el botón manual "Saltar al siguiente" (o otra cadena) ya está
  // preparando este mismo grupo justo ahora, no se duplica: se cierra esta
  // pestaña vieja (ya no hace falta, la otra vía se encarga) y se sale.
  if (inFlightPrep.has(next.id)) {
    await page.close().catch(() => {});
    return;
  }
  inFlightPrep.add(next.id);

  try {
    // Se reutiliza la MISMA pestaña que ya estaba abierta y publicada, en vez
    // de abrir una nueva: así el siguiente grupo queda listo tan rápido como
    // en el flujo manual (que siempre usó la misma ventana), sin el tiempo
    // extra de cargar una pestaña desde cero.
    const result = await fillGroupPost(page, {
      groupUrl: next.url,
      caption: captionWithPhone(post, { includeLink: true }),
      linkUrl: '',
      imageUrl: post.image_url,
      windowMode,
      pinTopmost
    });
    if (result.status === 'ready_with_warning') {
      // A diferencia del flujo manual (donde el aviso aparece en un cartel en
      // el panel), esta preparación automática no tiene a quién avisarle en
      // el momento — así que, como mínimo, se deja constancia en esta
      // consola para que no pase completamente desapercibido.
      console.warn(`⚠️  Aviso al preparar automáticamente "${next.url}": ${result.message}`);
    }
    if (result.page) {
      // No se espera (no "await" del lado de arriba de la cadena): cada
      // eslabón vigila su propia ventana por su cuenta.
      autoAdvanceChain(postId, next.id, result.page, result.hasDialog, windowMode, pinTopmost);
    }
  } catch (err) {
    console.error('No se pudo preparar automáticamente el siguiente grupo:', err.message);
  } finally {
    // Se libera aquí (no se espera a que se publique): el candado solo existe
    // para que dos caminos no empiecen a preparar el mismo grupo a la vez,
    // no para bloquear reintentos futuros si esto falló o si el usuario
    // vuelve a necesitar prepararlo más tarde.
    inFlightPrep.delete(next.id);
  }
}

router.patch('/:postId/destinations/:pdId', async (req, res) => {
  try {
    const { checked } = req.body;
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').get(req.params.postId);
    if (!post) return res.status(404).json({ error: 'Publicación no encontrada' });

    const pd = await db.prepare('SELECT * FROM post_destinations WHERE id = ? AND post_id = ?')
      .get(req.params.pdId, req.params.postId);
    if (!pd) return res.status(404).json({ error: 'Destino no encontrado en esta publicación' });

    if (!checked) {
      await db.prepare(`UPDATE post_destinations SET status = 'pending', checked_at = NULL WHERE id = ?`)
        .run(pd.id);
      return res.json({ id: pd.id, status: 'pending' });
    }

    // Marcado como completado: se guarda al instante (sin botón aparte de "guardar")
    const result = await finalizeDestination(post, pd);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Abre (o reutiliza) una ventana de Chromium con la sesión guardada del usuario,
// va al grupo de Facebook de este destino manual, y deja el texto + imagen listos
// en el cuadro de publicación. NUNCA hace clic en "Publicar": eso lo hace el
// usuario a mano, revisando el resultado en el propio navegador.
router.post('/:postId/destinations/:pdId/open-browser', async (req, res) => {
  console.log(`🔎 [open-browser] llamada recibida — post ${req.params.postId}, destino ${req.params.pdId}, hora ${new Date().toISOString()}`);
  try {
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').get(req.params.postId);
    if (!post) return res.status(404).json({ error: 'Publicación no encontrada' });

    const pd = await db.prepare('SELECT * FROM post_destinations WHERE id = ? AND post_id = ?')
      .get(req.params.pdId, req.params.postId);
    if (!pd) return res.status(404).json({ error: 'Destino no encontrado en esta publicación' });
    if (pd.kind !== 'manual' || !pd.url) {
      return res.status(400).json({ error: 'Este destino no tiene un enlace de grupo válido' });
    }

    // Mismo candado que usa la cadena automática: si ese grupo ya se está
    // preparando en este mismo instante por otro camino, no se duplica.
    if (inFlightPrep.has(pd.id)) {
      return res.status(409).json({ error: 'Este grupo ya se está preparando en este momento, espera un momento y revisa la ventana.' });
    }
    inFlightPrep.add(pd.id);

    const [windowModeSetting, pinTopmostSetting] = await Promise.all([
      db.prepare("SELECT value FROM settings WHERE key = 'browser_window_mode'").get(),
      db.prepare("SELECT value FROM settings WHERE key = 'browser_pin_topmost'").get()
    ]);
    const windowMode = windowModeSetting?.value || 'normal';
    const pinTopmost = pinTopmostSetting?.value === '1';
    let result;
    try {
      result = await prepareGroupPost({
        groupUrl: pd.url,
        caption: captionWithPhone(post, { includeLink: true }),
        linkUrl: '',
        imageUrl: post.image_url,
        windowMode,
        pinTopmost
      });
    } finally {
      // Se libera apenas termina de prepararse (no se espera a que se
      // publique): el candado solo evita que dos caminos empiecen a
      // preparar el mismo grupo a la vez.
      inFlightPrep.delete(pd.id);
    }

    // La página de Playwright no se puede mandar como JSON (referencias
    // circulares internas): se guarda aparte para vigilarla en segundo
    // plano, y se quita del objeto antes de responder.
    const page = result.page;
    const hasDialog = result.hasDialog;
    delete result.page;
    delete result.hasDialog;
    res.json(result);

    // Si quedó lista, se vigila en segundo plano (sin bloquear esta
    // respuesta) para detectar en cuanto el usuario le dé clic a "Publicar"
    // dentro de Facebook, y avanzar solo al siguiente grupo pendiente.
    if (page && result.status && result.status.startsWith('ready')) {
      autoAdvanceChain(post.id, pd.id, page, hasDialog, windowMode, pinTopmost);
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Lista los perfiles de Google Chrome instalados en esta PC (para que el
// usuario elija de cuál importar la sesión de Facebook ya iniciada).
router.get('/browser/chrome-profiles', (req, res) => {
  try {
    const profiles = listChromeProfiles();
    res.json({ profiles });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Copia la sesión de Facebook (cookies) desde el Chrome real de esta PC hacia
// el navegador que usa la automatización, para no tener que volver a iniciar
// sesión desde ahí (lo cual Facebook suele tratar como actividad sospechosa).
router.post('/browser/import-chrome-session', async (req, res) => {
  const { profileFolder } = req.body || {};
  try {
    await importChromeSession(profileFolder || 'Default');
    res.json({ imported: true, message: 'Sesión importada. Ya puedes usar "Preparar en navegador" sin iniciar sesión de nuevo.' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- Login remoto de Facebook (modo servidor / Railway, sin ventana visible) ----
router.get('/browser/mode', (req, res) => {
  res.json({ server: isServerMode() });
});

router.post('/browser/remote-login/start', async (req, res) => {
  try { res.json(await startRemoteLogin()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/browser/remote-login/state', async (req, res) => {
  try { res.json(await remoteLoginState()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/browser/remote-login/screenshot', async (req, res) => {
  try {
    const buf = await remoteLoginScreenshot();
    if (!buf) return res.status(404).json({ error: 'No hay ventana de login abierta.' });
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
    res.send(buf);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/browser/remote-login/click', async (req, res) => {
  try { await remoteLoginClick(req.body?.x, req.body?.y); res.json({ ok: true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/browser/remote-login/type', async (req, res) => {
  try { await remoteLoginType(req.body?.text); res.json({ ok: true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/browser/remote-login/key', async (req, res) => {
  try { await remoteLoginKey(req.body?.key); res.json({ ok: true }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/browser/remote-login/scroll', async (req, res) => {
  try { await remoteLoginScroll(req.body?.deltaY); res.json({ ok: true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/browser/remote-login/close', async (req, res) => {
  await closeRemoteLogin();
  res.json({ ok: true });
});

router.post('/browser/import-cookies', async (req, res) => {
  try {
    const n = await importFacebookCookies(req.body?.cookies);
    res.json({ imported: true, count: n, message: `Sesión importada (${n} cookies). Ya puedes usar «Preparar en navegador».` });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// Quita el fijado ("siempre encima de todo") de la última ventana de Chrome
// automatizada que se usó, por si el usuario quiere moverla/minimizarla.
router.post('/browser/unpin-window', (req, res) => {
  try {
    unpinCurrentWindow();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = { router, publishPost };
