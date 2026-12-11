const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { setSessionCookie, clearSessionCookie, isAuthenticated } = require('../middleware/auth');

// Protección simple contra intentos de fuerza bruta (en memoria)
const attemptsByIp = new Map();
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

function getIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

function isLockedOut(ip) {
  const entry = attemptsByIp.get(ip);
  if (!entry) return false;
  if (entry.count < MAX_ATTEMPTS) return false;
  if (Date.now() - entry.lastAttempt > LOCKOUT_MS) {
    attemptsByIp.delete(ip);
    return false;
  }
  return true;
}

function registerFailure(ip) {
  const entry = attemptsByIp.get(ip) || { count: 0, lastAttempt: 0 };
  entry.count += 1;
  entry.lastAttempt = Date.now();
  attemptsByIp.set(ip, entry);
}

function clearFailures(ip) {
  attemptsByIp.delete(ip);
}

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

router.get('/status', (req, res) => {
  res.json({ authenticated: isAuthenticated(req) });
});

router.post('/login', (req, res) => {
  const ip = getIp(req);
  if (isLockedOut(ip)) {
    return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.' });
  }

  const { password } = req.body;
  const expected = process.env.ADMIN_PASSWORD;

  if (!expected) {
    return res.status(500).json({ error: 'El servidor no tiene configurada ADMIN_PASSWORD en el archivo .env' });
  }

  if (!password || !safeCompare(password, expected)) {
    registerFailure(ip);
    return res.status(401).json({ error: 'Contraseña incorrecta' });
  }

  clearFailures(ip);
  setSessionCookie(req, res);
  res.json({ ok: true });
});

router.post('/logout', (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

module.exports = router;
