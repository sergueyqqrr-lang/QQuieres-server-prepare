const express = require('express');
const router = express.Router();
const db = require('../db');
const { CATEGORIES } = require('../services/categorizer');

// Endpoint público (sin autenticación): solo expone lo necesario para mostrar
// la galería a cualquier visitante. Nunca incluye tokens, cuentas ni IDs internos.
router.get('/gallery', async (req, res) => {
  try {
    const posts = await db.prepare(`
      SELECT id, caption, image_url, category, scheduled_at, status, phone, price, availability
      FROM posts
      WHERE image_url IS NOT NULL AND status = 'published' AND hidden_from_gallery IS NOT TRUE
      ORDER BY scheduled_at DESC
    `).all();

    let gallery_phone = '';
    try {
      const row = await db.prepare(
        "SELECT value FROM settings WHERE key = 'gallery_phone'"
      ).get();
      gallery_phone = (row && row.value) || '';
    } catch (_) {
      gallery_phone = '';
    }

    res.json({
      posts,
      gallery_phone,
      categories: CATEGORIES.map(({ id, label, emoji }) => ({ id, label, emoji }))
    });
  } catch (err) {
    const msg = String(err.message || '').toLowerCase();
    // Si la columna hidden_from_gallery todavía no existe (puede pasar justo
    // al arrancar el servidor, antes de que termine de crearse sola),
    // reintentar sin ese filtro en vez de romper la galería entera.
    if (msg.includes('hidden_from_gallery')) {
      try {
        const posts = await db.prepare(`
          SELECT id, caption, image_url, category, scheduled_at, status, phone, price, availability
          FROM posts
          WHERE image_url IS NOT NULL AND status = 'published'
          ORDER BY scheduled_at DESC
        `).all();
        let gallery_phone = '';
        try {
          const row = await db.prepare(
            "SELECT value FROM settings WHERE key = 'gallery_phone'"
          ).get();
          gallery_phone = (row && row.value) || '';
        } catch (_) {}
        return res.json({
          posts,
          gallery_phone,
          categories: CATEGORIES.map(({ id, label, emoji }) => ({ id, label, emoji }))
        });
      } catch (err2) {
        return res.status(500).json({ error: err2.message });
      }
    }
    // Si la columna phone no existe aún en posts, reintentar sin ella
    if (msg.includes('phone')) {
      try {
        const posts = await db.prepare(`
          SELECT id, caption, image_url, category, scheduled_at, status, phone, price, availability
          FROM posts
          WHERE image_url IS NOT NULL AND status = 'published' AND hidden_from_gallery IS NOT TRUE
          ORDER BY scheduled_at DESC
        `).all();
        let gallery_phone = '';
        try {
          const row = await db.prepare(
            "SELECT value FROM settings WHERE key = 'gallery_phone'"
          ).get();
          gallery_phone = (row && row.value) || '';
        } catch (_) {}
        return res.json({
          posts,
          gallery_phone,
          categories: CATEGORIES.map(({ id, label, emoji }) => ({ id, label, emoji }))
        });
      } catch (err2) {
        return res.status(500).json({ error: err2.message });
      }
    }
    res.status(500).json({ error: err.message });
  }
});

// Teléfono de contacto de la galería (público, sin login)
router.get('/gallery-phone', async (req, res) => {
  try {
    const row = await db.prepare(
      "SELECT value FROM settings WHERE key = 'gallery_phone'"
    ).get();
    res.json({ gallery_phone: (row && row.value) || '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/categories', (req, res) => {
  res.json(CATEGORIES.map(({ id, label, emoji }) => ({ id, label, emoji })));
});

module.exports = router;
