require('dotenv').config();
const express = require('express');
const path = require('path');

const accountsRouter = require('./routes/accounts');
const destinationsRouter = require('./routes/destinations');
const { router: postsRouter } = require('./routes/posts');
const settingsRouter = require('./routes/settings');
const authRouter = require('./routes/auth');
const facebookAuthRouter = require('./routes/facebookAuth');
const publicRouter = require('./routes/public');
const uploadsRouter = require('./routes/uploads');
const { requireAuth } = require('./middleware/auth');
const { startScheduler } = require('./scheduler');

if (!process.env.ADMIN_PASSWORD) {
  console.warn('⚠️  ADMIN_PASSWORD no está configurada en .env — nadie podrá iniciar sesión en el panel.');
}
if (!process.env.SESSION_SECRET) {
  console.warn('⚠️  SESSION_SECRET no está configurada en .env — configúrala antes de publicar el panel en internet.');
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Login (público)
app.use('/api/auth', authRouter);
app.get('/login.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// Galería pública
app.use('/api/public', publicRouter);
app.get('/galeria.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'galeria.html'));
});

// Panel (requiere login)
app.get('/', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use('/api/facebook', requireAuth, facebookAuthRouter);
app.use('/api/accounts', requireAuth, accountsRouter);
app.use('/api/destinations', requireAuth, destinationsRouter);
app.use('/api/posts', requireAuth, postsRouter);
app.use('/api/settings', requireAuth, settingsRouter);

// Subida de imágenes (sin login, para que localhost pueda subir a Railway)
app.use('/api/uploads', uploadsRouter);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Panel disponible en http://localhost:${PORT}`);
  console.log(`Galería pública en http://localhost:${PORT}/galeria.html`);
  startScheduler();
});
