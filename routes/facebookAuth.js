const express = require('express');
const crypto = require('crypto');
const fetch = require('node-fetch');
const router = express.Router();
const db = require('../db');

const GRAPH_VERSION = 'v20.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const STATE_COOKIE = 'fb_oauth_state';

// Permisos necesarios: listar páginas, publicar en ellas, leer datos básicos
// de Instagram y publicar contenido en cuentas de Instagram Business.
const SCOPES = [
  'pages_show_list',
  'pages_manage_posts',
  'pages_read_engagement',
  'business_management',
  'instagram_basic',
  'instagram_content_publish'
].join(',');

function getRedirectUri(req) {
  // Si defines FACEBOOK_REDIRECT_URI en .env se usa esa (recomendado en
  // producción). Si no, se calcula a partir de la petición (útil en local).
  if (process.env.FACEBOOK_REDIRECT_URI) return process.env.FACEBOOK_REDIRECT_URI;
  return `${req.protocol}://${req.get('host')}/api/facebook/callback`;
}

function requireAppCredentials(req, res) {
  if (!process.env.FACEBOOK_APP_ID || !process.env.FACEBOOK_APP_SECRET) {
    res.status(500).json({
      error: 'Faltan FACEBOOK_APP_ID y/o FACEBOOK_APP_SECRET en el archivo .env. ' +
        'Consulta el README (sección 2) para obtenerlos en developers.facebook.com/apps.'
    });
    return false;
  }
  return true;
}

// --- Paso 1: redirige al usuario al diálogo de autorización de Facebook ---
router.get('/login', (req, res) => {
  if (!requireAppCredentials(req, res)) return;

  const state = crypto.randomBytes(24).toString('hex');
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  // Cookie de un solo uso, de corta vida, solo para validar el "state" (CSRF).
  res.setHeader('Set-Cookie',
    `${STATE_COOKIE}=${state}; HttpOnly; Path=/; Max-Age=600; SameSite=Lax${secure ? '; Secure' : ''}`
  );

  const params = new URLSearchParams({
    client_id: process.env.FACEBOOK_APP_ID,
    redirect_uri: getRedirectUri(req),
    state,
    scope: SCOPES,
    response_type: 'code'
  });

  res.redirect(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${params.toString()}`);
});

// --- Paso 2: Facebook redirige aquí con un "code" (o un error) ---
router.get('/callback', async (req, res) => {
  if (!requireAppCredentials(req, res)) return;

  const { code, state, error, error_description } = req.query;

  if (error) {
    return res.redirect(`/?fb_error=${encodeURIComponent(error_description || error)}`);
  }

  const cookies = req.headers.cookie || '';
  const cookieMatch = cookies.match(new RegExp(`${STATE_COOKIE}=([^;]+)`));
  const savedState = cookieMatch ? cookieMatch[1] : null;
  // Borra la cookie de state en cuanto se usa, sea válida o no.
  res.setHeader('Set-Cookie', `${STATE_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);

  if (!code || !state || !savedState || state !== savedState) {
    return res.redirect('/?fb_error=' + encodeURIComponent('Estado inválido o expirado, intenta conectar de nuevo.'));
  }

  try {
    // 2.1: intercambia "code" por un token de usuario de corta duración
    const tokenParams = new URLSearchParams({
      client_id: process.env.FACEBOOK_APP_ID,
      client_secret: process.env.FACEBOOK_APP_SECRET,
      redirect_uri: getRedirectUri(req),
      code
    });
    const shortRes = await fetch(`${GRAPH_BASE}/oauth/access_token?${tokenParams.toString()}`);
    const shortData = await shortRes.json();
    if (!shortRes.ok) {
      throw new Error(shortData.error?.message || 'No se pudo obtener el token inicial de Facebook');
    }

    // 2.2: intercambia el token corto por uno de usuario de larga duración (~60 días)
    const exchangeParams = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: process.env.FACEBOOK_APP_ID,
      client_secret: process.env.FACEBOOK_APP_SECRET,
      fb_exchange_token: shortData.access_token
    });
    const longRes = await fetch(`${GRAPH_BASE}/oauth/access_token?${exchangeParams.toString()}`);
    const longData = await longRes.json();
    if (!longRes.ok) {
      throw new Error(longData.error?.message || 'No se pudo alargar el token de usuario');
    }
    const userToken = longData.access_token;

    // 2.3: con el token de usuario, obtiene todas las páginas administradas.
    // Los "page access token" que vienen aquí no caducan mientras el usuario
    // no revoque el permiso, así que no hace falta refrescarlos.
    const accountsParams = new URLSearchParams({
      access_token: userToken,
      fields: 'id,name,access_token,instagram_business_account{id,username}'
    });
    const pagesRes = await fetch(`${GRAPH_BASE}/me/accounts?${accountsParams.toString()}`);
    const pagesData = await pagesRes.json();
    if (!pagesRes.ok) {
      throw new Error(pagesData.error?.message || 'No se pudieron listar tus páginas de Facebook');
    }

    const pages = pagesData.data || [];
    let connected = 0;

    const upsert = db.prepare(`
      INSERT INTO accounts (platform, name, external_id, access_token)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(platform, external_id) DO UPDATE SET
        name = excluded.name,
        access_token = excluded.access_token
    `);

    for (const page of pages) {
      await upsert.run('facebook_page', page.name, page.id, page.access_token);
      connected++;

      if (page.instagram_business_account?.id) {
        const igName = page.instagram_business_account.username
          ? `@${page.instagram_business_account.username}`
          : `${page.name} (Instagram)`;
        // El token de la Página también sirve para publicar en la cuenta de
        // Instagram Business vinculada a ella.
        await upsert.run('instagram', igName, page.instagram_business_account.id, page.access_token);
        connected++;
      }
    }

    res.redirect(`/?fb_connected=${connected}`);
  } catch (err) {
    res.redirect(`/?fb_error=${encodeURIComponent(err.message)}`);
  }
});

module.exports = router;
