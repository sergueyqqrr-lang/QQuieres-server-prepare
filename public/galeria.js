let categories = [];
let allPosts = [];
let galleryFilter = 'all';

async function loadCategories() {
  const res = await fetch('/api/public/categories');
  categories = await res.json();
}

function getCategoryMeta(id) {
  return categories.find(c => c.id === id) || { id, label: id || 'General', emoji: '📌' };
}

async function loadGallery() {
  const res = await fetch('/api/public/gallery');
  allPosts = await res.json();
  renderGalleryFilters(allPosts);
  renderGallery(allPosts);
}

function renderGalleryFilters(posts) {
  const container = document.getElementById('galleryFilters');
  const counts = {};
  posts.forEach(p => { counts[p.category] = (counts[p.category] || 0) + 1; });

  const chips = [{ id: 'all', label: 'Todas', emoji: '🗂️', count: posts.length }]
    .concat(categories.filter(c => counts[c.id]).map(c => ({ ...c, count: counts[c.id] })));

  if (posts.length === 0) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = chips.map(c => `
    <span class="chip gallery-chip ${galleryFilter === c.id ? 'selected' : ''}" data-cat="${c.id}">
      ${c.emoji} ${c.label} <span class="chip-count">${c.count}</span>
    </span>
  `).join('');

  container.querySelectorAll('.gallery-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      galleryFilter = chip.dataset.cat;
      renderGalleryFilters(allPosts);
      renderGallery(allPosts);
    });
  });
}

function renderGallery(posts) {
  const grid = document.getElementById('galleryGrid');
  const filtered = galleryFilter === 'all' ? posts : posts.filter(p => p.category === galleryFilter);

  if (posts.length === 0) {
    grid.innerHTML = '<p class="empty-hint">Todavía no hay publicaciones en la galería.</p>';
    return;
  }
  if (filtered.length === 0) {
    grid.innerHTML = '<p class="empty-hint">No hay publicaciones en esta categoría.</p>';
    return;
  }

  grid.innerHTML = filtered.map(p => {
    const cat = getCategoryMeta(p.category);
    return `
      <div class="gallery-item">
        <img src="${p.image_url}" alt="" loading="lazy" onerror="this.parentElement.classList.add('img-broken')">
        <div class="gallery-cat-badge">${cat.emoji} ${cat.label}</div>
        <div class="gallery-overlay">
          <div class="gallery-caption">${escapeHtml(p.caption || '')}</div>
          <div class="gallery-date mono">${new Date(p.scheduled_at).toLocaleString('es-ES')}</div>
        </div>
      </div>
    `;
  }).join('');
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

loadCategories().then(loadGallery);
setInterval(loadGallery, 60000);
