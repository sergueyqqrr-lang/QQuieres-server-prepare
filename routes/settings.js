const express = require('express');
const router = express.Router();
const db = require('../db');

// Devuelve todas las configuraciones guardadas
router.get('/', async (req, res) => {
  try {
    const rows = await db.prepare('SELECT key, value FROM settings').all();
    const settings = {};
    rows.forEach(r => { settings[r.key] = r.value; });
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guarda/actualiza el enlace público de la galería
router.post('/gallery-url', async (req, res) => {
  try {
    const { gallery_url } = req.body;
    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('gallery_url', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(gallery_url || '');
    res.json({ gallery_url: gallery_url || '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guarda/actualiza el teléfono de contacto de la galería pública (solo admin)
router.post('/gallery-phone', async (req, res) => {
  try {
    const phone = String(req.body.gallery_phone || req.body.phone || '').trim();
    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('gallery_phone', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(phone);
    res.json({ gallery_phone: phone });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Activa/desactiva la publicación semi-automática: al marcar "✅ ya publiqué aquí"
// en un destino manual que tenga un webhook configurado, se dispara sola.
router.post('/auto-publish-on-check', async (req, res) => {
  try {
    const { enabled } = req.body;
    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('auto_publish_on_check', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(enabled ? '1' : '0');
    res.json({ auto_publish_on_check: enabled ? '1' : '0' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guarda cómo debe salir la ventana de Chrome cuando termina de preparar una
// publicación en un grupo: 'normal' (maximizada), 'fullscreen' (pantalla
// completa) o 'mini' (ventana pequeña en una esquina, para no estorbar).
router.post('/browser-window-mode', async (req, res) => {
  try {
    const { mode } = req.body;
    const validModes = ['normal', 'fullscreen', 'mini'];
    const finalMode = validModes.includes(mode) ? mode : 'normal';
    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('browser_window_mode', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(finalMode);
    res.json({ browser_window_mode: finalMode });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guarda si la ventana de Chrome debe quedar "fijada" (siempre por encima de
// las demás ventanas, como una chincheta) cuando termina de preparar una
// publicación. Distinto de bringToFront: esto no depende de que Windows le
// "regale" el foco a la ventana (algo que bloquea por seguridad), sino que
// cambia el orden de apilamiento de forma permanente hasta que se suelte.
router.post('/browser-pin-topmost', async (req, res) => {
  try {
    const { enabled } = req.body;
    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('browser_pin_topmost', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(enabled ? '1' : '0');
    res.json({ browser_pin_topmost: enabled ? '1' : '0' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guarda qué carpetas de "Destinos manuales" deben aparecer como opciones al
// crear una publicación nueva (ventana de "preparar publicaciones"). Así, un
// grupo recién agregado no aparece ahí automáticamente — solo los de las
// carpetas que el usuario decida mostrar.
router.post('/composer-visible-folders', async (req, res) => {
  try {
    const { folders } = req.body;
    const list = Array.isArray(folders) ? folders : [];
    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('composer_visible_folders', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(list));
    res.json({ composer_visible_folders: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
