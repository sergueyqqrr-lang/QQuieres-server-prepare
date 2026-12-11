const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const router = express.Router();

const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const UPLOADS_DIR = path.join(__dirname, '..', 'public', 'uploads');
const UPLOAD_TARGET = process.env.UPLOAD_TARGET || '';

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const memoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) {
      return cb(new Error('Formato no permitido. Usa JPG, PNG, GIF o WEBP.'));
    }
    cb(null, true);
  }
});

const diskUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
      const safeExt = ALLOWED_EXT.has(ext) ? ext : '.jpg';
      cb(null, `img-${Date.now()}-${Math.round(Math.random() * 1e9)}${safeExt}`);
    }
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) {
      return cb(new Error('Formato no permitido. Usa JPG, PNG, GIF o WEBP.'));
    }
    cb(null, true);
  }
});

router.post('/image', (req, res) => {
  // Si hay UPLOAD_TARGET (localhost), reenviar la imagen a Railway
  if (UPLOAD_TARGET) {
    memoryUpload.single('image')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message });
      if (!req.file) return res.status(400).json({ error: 'No se recibió ninguna imagen' });

      try {
        const form = new FormData();
        const blob = new Blob([req.file.buffer], { type: req.file.mimetype });
        form.append('image', blob, req.file.originalname);

        const response = await fetch(UPLOAD_TARGET, {
          method: 'POST',
          body: form
        });

        const text = await response.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          return res.status(500).json({
            error: 'Railway no devolvió JSON. Revisa UPLOAD_TARGET. Respuesta: ' + text.slice(0, 150)
          });
        }

        if (!response.ok) {
          return res.status(response.status).json(data);
        }
        return res.json(data);
      } catch (e) {
        return res.status(500).json({ error: 'No se pudo subir la imagen a Railway: ' + e.message });
      }
    });
    return;
  }

  // En Railway: guardar en disco
  diskUpload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No se recibió ninguna imagen' });

    const host = req.get('host');
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const publicUrl = `${protocol}://${host}/uploads/${req.file.filename}`;

    res.json({
      image_url: publicUrl,
      filename: req.file.filename
    });
  });
});

module.exports = router;
