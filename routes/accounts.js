const express = require('express');
const router = express.Router();
const db = require('../db');

router.get('/', async (req, res) => {
  try {
    const accounts = await db.prepare(
      'SELECT id, platform, name, external_id, created_at FROM accounts ORDER BY created_at DESC'
    ).all();
    res.json(accounts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const { platform, name, external_id, access_token } = req.body;
    if (!platform || !name || !external_id || !access_token) {
      return res.status(400).json({ error: 'Faltan campos: platform, name, external_id, access_token' });
    }
    if (!['facebook_page', 'instagram'].includes(platform)) {
      return res.status(400).json({ error: 'platform debe ser facebook_page o instagram' });
    }
    const stmt = db.prepare(
      'INSERT INTO accounts (platform, name, external_id, access_token) VALUES (?, ?, ?, ?)'
    );
    const info = await stmt.run(platform, name, external_id, access_token);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    await db.prepare('DELETE FROM accounts WHERE id = ?').run(req.params.id);
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
