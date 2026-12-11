const fetch = require('node-fetch');

const GRAPH_VERSION = 'v20.0';
const BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

/**
 * Publica en una Página de Facebook.
 * Si hay image_url, publica como foto (con caption). Si no, publica como post de texto/link.
 */
async function publishToFacebookPage({ externalId, accessToken, caption, imageUrl, linkUrl }) {
  let url, params;

  if (imageUrl) {
    url = `${BASE}/${externalId}/photos`;
    // El endpoint de fotos de Facebook no admite un parámetro "link" aparte
    // (eso solo existe para posts de texto en /feed), así que si hay un
    // enlace se añade al final del caption. Facebook detecta la URL en el
    // texto y la muestra como enlace clicable en la publicación.
    const fullCaption = [caption || '', linkUrl || ''].filter(Boolean).join('\n\n');
    params = new URLSearchParams({
      url: imageUrl,
      caption: fullCaption,
      access_token: accessToken
    });
  } else {
    url = `${BASE}/${externalId}/feed`;
    params = new URLSearchParams({
      message: caption || '',
      access_token: accessToken
    });
    if (linkUrl) params.append('link', linkUrl);
  }

  const res = await fetch(url, { method: 'POST', body: params });
  const data = await res.json();

  if (!res.ok) {
    throw new Error(data.error?.message || 'Error al publicar en Facebook');
  }
  return data;
}

/**
 * Publica en una cuenta de Instagram Business/Creator.
 * Requiere imageUrl (Instagram exige contenido visual). Proceso en 2 pasos:
 * 1) crear el contenedor de medios, 2) publicarlo.
 */
async function publishToInstagram({ externalId, accessToken, caption, imageUrl }) {
  if (!imageUrl) {
    throw new Error('Instagram requiere una imagen (image_url) para publicar.');
  }

  const createParams = new URLSearchParams({
    image_url: imageUrl,
    caption: caption || '',
    access_token: accessToken
  });
  const createRes = await fetch(`${BASE}/${externalId}/media`, {
    method: 'POST',
    body: createParams
  });
  const createData = await createRes.json();
  if (!createRes.ok) {
    throw new Error(createData.error?.message || 'Error al crear el contenedor de Instagram');
  }

  const publishParams = new URLSearchParams({
    creation_id: createData.id,
    access_token: accessToken
  });
  const publishRes = await fetch(`${BASE}/${externalId}/media_publish`, {
    method: 'POST',
    body: publishParams
  });
  const publishData = await publishRes.json();
  if (!publishRes.ok) {
    throw new Error(publishData.error?.message || 'Error al publicar en Instagram');
  }

  return publishData;
}

async function publishToAccount(account, { caption, imageUrl, linkUrl }) {
  if (account.platform === 'facebook_page') {
    return publishToFacebookPage({
      externalId: account.external_id,
      accessToken: account.access_token,
      caption,
      imageUrl,
      linkUrl
    });
  }
  if (account.platform === 'instagram') {
    return publishToInstagram({
      externalId: account.external_id,
      accessToken: account.access_token,
      caption,
      imageUrl
    });
  }
  throw new Error(`Plataforma no soportada: ${account.platform}`);
}

module.exports = { publishToFacebookPage, publishToInstagram, publishToAccount };
