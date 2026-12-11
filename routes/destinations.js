const express = require('express');
const router = express.Router();
const db = require('../db');

// Lista todos los destinos manuales guardados (grupos de Facebook, Revolico, otros sitios)
router.get('/', async (req, res) => {
  try {
    const destinations = await db.prepare(
      'SELECT id, name, url, platform, webhook_url, folder, created_at FROM destinations ORDER BY folder ASC, created_at DESC'
    ).all();
    res.json(destinations);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guarda un destino manual una sola vez: nombre + enlace (+ plataforma opcional
// y webhook opcional para publicación semi-automática avanzada)
router.post('/', async (req, res) => {
  try {
    const { name, url, platform, webhook_url, folder } = req.body;
    if (!name || !url) {
      return res.status(400).json({ error: 'Faltan campos: name, url' });
    }
    const validPlatforms = ['grupo_facebook', 'revolico', 'otro'];
    const finalPlatform = validPlatforms.includes(platform) ? platform : 'otro';
    const finalFolder = (folder && folder.trim()) ? folder.trim() : 'General';
    const stmt = db.prepare(
      'INSERT INTO destinations (name, url, platform, webhook_url, folder) VALUES (?, ?, ?, ?, ?)'
    );
    const info = await stmt.run(name, url, finalPlatform, webhook_url || null, finalFolder);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/:id', async (req, res) => {
  try {
    const { folder } = req.body;
    if (!folder || !folder.trim()) return res.status(400).json({ error: 'Falta el nombre de la carpeta' });
    await db.prepare('UPDATE destinations SET folder = ? WHERE id = ?').run(folder.trim(), req.params.id);
    res.json({ id: Number(req.params.id), folder: folder.trim() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    await db.prepare('DELETE FROM destinations WHERE id = ?').run(req.params.id);
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
