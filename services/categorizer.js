// Categorías disponibles y las palabras clave que las detectan automáticamente
// en el texto de la publicación. El orden importa: se evalúan de arriba a abajo
// y se asigna la primera categoría que haga match. "general" es el respaldo final.
const CATEGORIES = [
  {
    id: 'ofertas',
    label: 'Ofertas y Promociones',
    emoji: '🏷️',
    keywords: ['oferta', 'ofertas', 'descuento', 'descuentos', 'promo', 'promoción', 'promocion',
      'rebaja', 'rebajas', 'gratis', '% off', 'liquidación', 'liquidacion', 'black friday', '2x1', '3x2']
  },
  {
    id: 'productos',
    label: 'Productos',
    emoji: '📦',
    keywords: ['producto', 'productos', 'nuevo producto', 'nueva colección', 'lanzamiento',
      'colección', 'coleccion', 'catálogo', 'catalogo', 'ya disponible', 'stock']
  },
  {
    id: 'eventos',
    label: 'Eventos',
    emoji: '📅',
    keywords: ['evento', 'eventos', 'taller', 'webinar', 'feria', 'exposición', 'exposicion',
      'charla', 'conferencia', 'inauguración', 'inauguracion', 'te esperamos', 'nos vemos en']
  },
  {
    id: 'noticias',
    label: 'Noticias',
    emoji: '📰',
    keywords: ['noticia', 'noticias', 'anuncio', 'comunicado', 'actualización', 'actualizacion',
      'novedad', 'novedades', 'informamos']
  },
  {
    id: 'testimonios',
    label: 'Testimonios',
    emoji: '⭐',
    keywords: ['testimonio', 'opinión', 'opinion', 'reseña', 'resena', 'review', 'nuestros clientes dicen']
  },
  {
    id: 'general',
    label: 'General',
    emoji: '📌',
    keywords: []
  }
];

const VALID_IDS = new Set(CATEGORIES.map(c => c.id));

// Analiza el texto de una publicación y devuelve el id de categoría que mejor encaja.
function categorize(text) {
  if (!text) return 'general';
  const lower = text.toLowerCase();
  for (const cat of CATEGORIES) {
    if (cat.id === 'general') continue;
    if (cat.keywords.some(k => lower.includes(k))) return cat.id;
  }
  return 'general';
}

// Resuelve la categoría final de una publicación: respeta una categoría manual
// válida si se envía, o categoriza automáticamente en base al texto.
function resolveCategory(requestedCategory, caption) {
  if (requestedCategory && requestedCategory !== 'auto' && VALID_IDS.has(requestedCategory)) {
    return requestedCategory;
  }
  return categorize(caption);
}

function getCategoryMeta(id) {
  return CATEGORIES.find(c => c.id === id) || { id, label: id, emoji: '📌' };
}

module.exports = { CATEGORIES, categorize, resolveCategory, getCategoryMeta };
