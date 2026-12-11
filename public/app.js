// Si la sesión expira mientras se usa el panel, redirige al login automáticamente
const _nativeFetch = window.fetch;
window.fetch = async (...args) => {
  const res = await _nativeFetch(...args);
  const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
  if (res.status === 401 && url.startsWith('/api/') && !url.startsWith('/api/auth')) {
    window.location.href = '/login.html';
  }
  return res;
};
// Aviso que NO bloquea la página (a diferencia de alert(), que congela toda
// la pestaña hasta que se le da "Aceptar"). Se usa para los mensajes de
// "preparar en navegador", para que el panel pueda seguir refrescándose y
// activando el siguiente paso de inmediato, sin depender de que el usuario
// cierre el aviso primero.
function showNonBlockingNotice(message) {
  const notice = document.createElement('div');
  notice.style.cssText = 'position:fixed;top:16px;right:16px;max-width:360px;' +
    'background:#1f2937;color:#f3f4f6;border:1px solid #374151;border-radius:8px;' +
    'padding:14px 16px;z-index:99999;box-shadow:0 4px 16px rgba(0,0,0,0.35);' +
    'font-size:14px;line-height:1.4;white-space:pre-wrap;';
  const text = document.createElement('div');
  text.textContent = message;
  const closeBtn = document.createElement('button');
  closeBtn.textContent = 'Aceptar';
  closeBtn.style.cssText = 'margin-top:10px;padding:6px 12px;border:none;border-radius:6px;' +
    'background:#ea580c;color:white;cursor:pointer;font-weight:600;';
  closeBtn.onclick = () => notice.remove();
  notice.appendChild(text);
  notice.appendChild(closeBtn);
  document.body.appendChild(notice);
}
let accounts = [];
let selectedSingle = new Set();
let selectedBatch = new Set();
let destinations = [];
let selectedSingleDest = new Set();
let selectedBatchDest = new Set();
let categories = [];
let allPosts = [];
let galleryFilter = 'all';
let galleryUrl = '';
let openChecklists = new Set(); // ids de publicaciones con la checklist abierta
// Selección pendiente en el desplegable "Agregar grupo" (postId -> destinationId).
// Evita que el refresco automático cada 4s borre lo que el usuario acaba de elegir.
let pendingAddDest = {};
// Ahora que "Publicar y siguiente" ocurre solo (el servidor detecta cuándo
// le diste clic a "Publicar" dentro de Facebook y prepara el siguiente grupo
// por su cuenta), la checklist se refresca sola cada pocos segundos mientras
// esté abierta, para que veas el avance (✅ y 👉) sin tener que tocar nada.
// Si el usuario tiene abierto el desplegable "Agregar grupo", NO se refresca:
// si no, el <select> se destruye y la ventanita se cierra sola.
setInterval(() => {
  if (typeof preparingInFlight !== 'undefined' && preparingInFlight) return;
  openChecklists.forEach(postId => {
    const box = document.querySelector(`[data-checklist="${postId}"]`);
    if (!box) return;
    const select = box.querySelector('.checklist-add-dest-select');
    // Usuario eligiendo grupo → no tocar el DOM de esta checklist
    if (select && (document.activeElement === select || box.dataset.pickingDest === '1')) {
      return;
    }
    loadChecklist(postId);
  });
}, 4000);
// Cola de preparación: recuerda, por publicación, cuál grupo quedó recién
// preparado en el navegador, para que "Publicar y siguiente" (botón o atajo)
// sepa a cuál marcar como hecho y cuál preparar después. Nunca hace clic en
// "Publicar" dentro de Facebook — eso lo sigue haciendo el usuario a mano en
// la ventana del navegador; esto solo encadena el "siguiente" del lado del panel.
let activePrepared = {}; // postId -> pdId del último grupo preparado con éxito
// Evita dos "Preparar en navegador" a la vez (doble clic, Alt+P, refresco, etc.)
let preparingInFlight = false;

// --- Sesión ---
document.getElementById('logoutBtn').addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  window.location.href = '/login.html';
});
// --- Reloj ---
function tickClock() {
  document.getElementById('clock').textContent = new Date().toLocaleString('es-ES');
}
setInterval(tickClock, 1000);
tickClock();
// --- Retorno del flujo "Conectar con Facebook" (OAuth) ---
(function handleFacebookOAuthReturn() {
  const params = new URLSearchParams(window.location.search);
  const connected = params.get('fb_connected');
  const fbError = params.get('fb_error');
  if (connected !== null) {
    const n = Number(connected);
    alert(n > 0
      ? `✅ Se conectaron ${n} cuenta(s) desde Facebook (páginas e Instagram vinculado).`
      : 'No se encontró ninguna página para conectar. Verifica que tu usuario administre al menos una Página de Facebook.');
  } else if (fbError) {
    alert('❌ No se pudo conectar con Facebook: ' + fbError);
  }
  if (connected !== null || fbError) {
    window.history.replaceState({}, document.title, window.location.pathname);
  }
})();
// --- Cuentas ---
document.getElementById('toggleAccountForm').addEventListener('click', () => {
  document.getElementById('accountForm').classList.toggle('hidden');
});
document.getElementById('accountForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    platform: document.getElementById('acc_platform').value,
    name: document.getElementById('acc_name').value,
    external_id: document.getElementById('acc_external_id').value,
    access_token: document.getElementById('acc_token').value
  };
  const res = await fetch('/api/accounts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (res.ok) {
    e.target.reset();
    e.target.classList.add('hidden');
    loadAccounts();
  } else {
    const err = await res.json();
    alert('Error: ' + err.error);
  }
});
async function loadAccounts() {
  const res = await fetch('/api/accounts');
  accounts = await res.json();
  renderAccountsList();
  renderChipPicker('singleAccountsPicker', selectedSingle);
  renderChipPicker('batchAccountsPicker', selectedBatch);
}
function renderAccountsList() {
  const list = document.getElementById('accountsList');
  if (accounts.length === 0) {
    list.innerHTML = '<li class="empty-hint">Sin cuentas conectadas todavía.</li>';
    return;
  }
  list.innerHTML = accounts.map(a => `
    <li>
      <div class="acc-info">
        <span class="acc-platform">${a.platform === 'facebook_page' ? 'Facebook' : 'Instagram'}</span>
        <span>${a.name}</span>
      </div>
      <button class="acc-remove" data-id="${a.id}" title="Eliminar">&times;</button>
    </li>
  `).join('');
  list.querySelectorAll('.acc-remove').forEach(btn => {
    btn.addEventListener('click', async () => {
      await fetch(`/api/accounts/${btn.dataset.id}`, { method: 'DELETE' });
      loadAccounts();
    });
  });
}
function renderChipPicker(containerId, selectedSet) {
  const container = document.getElementById(containerId);
  if (accounts.length === 0) {
    container.innerHTML = '<span class="empty-hint">Conecta una cuenta primero.</span>';
    return;
  }
  container.innerHTML = accounts.map(a => `
    <span class="chip ${selectedSet.has(a.id) ? 'selected' : ''}" data-id="${a.id}">
      ${a.platform === 'facebook_page' ? '📘' : '📷'} ${a.name}
    </span>
  `).join('');
  container.querySelectorAll('.chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const id = Number(chip.dataset.id);
      if (selectedSet.has(id)) selectedSet.delete(id); else selectedSet.add(id);
      chip.classList.toggle('selected');
    });
  });
}
// --- Destinos manuales (grupos de Facebook, Revolico, otros) ---
document.getElementById('toggleDestinationForm').addEventListener('click', () => {
  document.getElementById('destinationForm').classList.toggle('hidden');
});
document.getElementById('destinationForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    platform: document.getElementById('dest_platform').value,
    name: document.getElementById('dest_name').value,
    url: document.getElementById('dest_url').value,
    folder: document.getElementById('dest_folder').value || 'General',
    webhook_url: document.getElementById('dest_webhook').value || null
  };
  const res = await fetch('/api/destinations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (res.ok) {
    e.target.reset();
    e.target.classList.add('hidden');
    loadDestinations();
  } else {
    const err = await res.json();
    alert('Error: ' + err.error);
  }
});
const platformLabel = { grupo_facebook: '📘 Grupo FB', revolico: '🛒 Revolico', otro: '🌐 Otro' };
async function loadDestinations() {
  const res = await fetch('/api/destinations');
  destinations = await res.json();
  renderDestinationsList();
  renderDestPicker('singleDestinationsPicker', selectedSingleDest);
  renderDestPicker('batchDestinationsPicker', selectedBatchDest);
}
// Carpetas de "Destinos manuales" que se deben ver como opciones al crear una
// publicación nueva. Empieza vacío (nada seleccionado) hasta que se carga lo
// guardado en el servidor, o hasta que el usuario elige alguna.
let composerVisibleFolders = new Set();
async function loadComposerVisibleFolders() {
  const res = await fetch('/api/settings');
  const settings = await res.json();
  try {
    const saved = JSON.parse(settings.composer_visible_folders || '[]');
    composerVisibleFolders = new Set(saved);
  } catch (_) {
    composerVisibleFolders = new Set();
  }
}
async function saveComposerVisibleFolders() {
  await fetch('/api/settings/composer-visible-folders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folders: [...composerVisibleFolders] })
  });
  renderDestPicker('singleDestinationsPicker', selectedSingleDest);
  renderDestPicker('batchDestinationsPicker', selectedBatchDest);
}
function renderDestinationsList() {
  const list = document.getElementById('destinationsList');
  if (destinations.length === 0) {
    list.innerHTML = '<li class="empty-hint">Sin destinos manuales todavía.</li>';
    return;
  }
  // Actualiza las sugerencias del campo "Carpeta" del formulario con las
  // carpetas que ya existen, para no tener que escribirlas de memoria.
  const folderNames = [...new Set(destinations.map(d => d.folder || 'General'))];
  const datalist = document.getElementById('dest_folder_options');
  if (datalist) datalist.innerHTML = folderNames.map(f => `<option value="${escapeHtml(f)}"></option>`).join('');
  const byFolder = new Map();
  destinations.forEach(d => {
    const folder = d.folder || 'General';
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder).push(d);
  });
  list.innerHTML = [...byFolder.entries()].map(([folder, items]) => `
    <details class="dest-folder" open>
      <summary>
        📁 ${escapeHtml(folder)} <span class="dest-folder-count">(${items.length})</span>
        <label class="dest-folder-visible" title="Mostrar los grupos de esta carpeta al preparar publicaciones nuevas">
          <input type="checkbox" class="dest-folder-visible-check" data-folder="${escapeHtml(folder)}" ${composerVisibleFolders.has(folder) ? 'checked' : ''}>
          Mostrar en Preparar publicaciones
        </label>
      </summary>
      <ul class="accounts-list">
        ${items.map(d => `
          <li>
            <div class="acc-info">
              <span class="acc-platform">${platformLabel[d.platform] || d.platform}${d.webhook_url ? ' · webhook ⚡' : ''}</span>
              <span>${d.name}</span>
            </div>
            <button class="acc-remove" data-id="${d.id}" title="Eliminar">&times;</button>
          </li>
        `).join('')}
      </ul>
    </details>
  `).join('');
  list.querySelectorAll('.acc-remove').forEach(btn => {
    btn.addEventListener('click', async () => {
      await fetch(`/api/destinations/${btn.dataset.id}`, { method: 'DELETE' });
      loadDestinations();
    });
  });
  list.querySelectorAll('.dest-folder-visible-check').forEach(checkbox => {
    checkbox.addEventListener('click', (e) => e.stopPropagation()); // no abrir/cerrar la carpeta al tocar el interruptor
    checkbox.addEventListener('change', async (e) => {
      const folder = e.target.dataset.folder;
      if (e.target.checked) composerVisibleFolders.add(folder);
      else composerVisibleFolders.delete(folder);
      await saveComposerVisibleFolders();
    });
  });
}
document.getElementById('toggleDestinationsPanel').addEventListener('click', (e) => {
  const body = document.getElementById('destinationsPanelBody');
  const collapsed = body.classList.toggle('collapsed');
  e.currentTarget.textContent = collapsed ? '▶' : '▼';
});
function renderDestPicker(containerId, selectedSet) {
  const container = document.getElementById(containerId);
  const visible = destinations.filter(d => composerVisibleFolders.has(d.folder || 'General'));
  if (destinations.length === 0) {
    container.innerHTML = '<span class="empty-hint">Añade un destino manual primero.</span>';
    return;
  }
  if (visible.length === 0) {
    container.innerHTML = '<span class="empty-hint">Ninguna carpeta está marcada como "Mostrar en Preparar publicaciones" todavía — actívala en "Destinos manuales".</span>';
    return;
  }
  const byFolder = new Map();
  visible.forEach(d => {
    const folder = d.folder || 'General';
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder).push(d);
  });
  container.innerHTML = [...byFolder.entries()].map(([folder, items]) => `
    <details class="dest-folder" open>
      <summary>📁 ${escapeHtml(folder)} <span class="dest-folder-count">(${items.length})</span></summary>
      <div class="dest-picker-chips">
        ${items.map(d => `
          <span class="chip ${selectedSet.has(d.id) ? 'selected' : ''}" data-id="${d.id}">
            ${platformLabel[d.platform] || '🌐'} ${d.name}
          </span>
        `).join('')}
      </div>
    </details>
  `).join('');
  container.querySelectorAll('.chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const id = Number(chip.dataset.id);
      if (selectedSet.has(id)) selectedSet.delete(id); else selectedSet.add(id);
      chip.classList.toggle('selected');
    });
  });
}
// Interruptor semi-automático: al marcar ✅ un destino con webhook, se publica solo
async function loadAutoPublishSetting() {
  const res = await fetch('/api/settings');
  const settings = await res.json();
  document.getElementById('auto_publish_toggle').checked = settings.auto_publish_on_check === '1';
}
document.getElementById('auto_publish_toggle').addEventListener('change', async (e) => {
  await fetch('/api/settings/auto-publish-on-check', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: e.target.checked })
  });
});
// --- Modo de ventana al preparar en navegador (maximizada / pantalla completa / miniatura) ---
async function loadBrowserWindowMode() {
  const res = await fetch('/api/settings');
  const settings = await res.json();
  document.getElementById('browser_window_mode').value = settings.browser_window_mode || 'normal';
}
document.getElementById('browser_window_mode').addEventListener('change', async (e) => {
  await fetch('/api/settings/browser-window-mode', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: e.target.value })
  });
});
// --- Fijar la ventana del navegador siempre visible (encima de todo) ---
async function loadBrowserPinTopmost() {
  const res = await fetch('/api/settings');
  const settings = await res.json();
  document.getElementById('browser_pin_topmost').checked = settings.browser_pin_topmost === '1';
}
document.getElementById('browser_pin_topmost').addEventListener('change', async (e) => {
  await fetch('/api/settings/browser-pin-topmost', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: e.target.checked })
  });
});
document.getElementById('unpin_window_btn').addEventListener('click', async () => {
  await fetch('/api/posts/browser/unpin-window', { method: 'POST' });
  alert('Ventana des-fijada.');
});
// --- Enlace de la galería ---
function defaultGalleryUrl() {
  return `${window.location.origin}/galeria.html`;
}
async function loadGalleryUrl() {
  const res = await fetch('/api/settings');
  const settings = await res.json();
  galleryUrl = settings.gallery_url || defaultGalleryUrl();
  document.getElementById('gallery_url_input').value = galleryUrl;
}

async function loadGalleryPhone() {
  const res = await fetch('/api/settings');
  const settings = await res.json();
  const phone = settings.gallery_phone || settings.contact_phone || '';
  const input = document.getElementById('gallery_phone_input');
  if (input) input.value = phone;
}

document.getElementById('galleryUrlForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const value = document.getElementById('gallery_url_input').value.trim();
  const res = await fetch('/api/settings/gallery-url', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ gallery_url: value })
  });
  if (res.ok) {
    galleryUrl = value;
    alert('Enlace de galería guardado.');
  }
});
// Abre la galería pública en una pestaña nueva, tal cual la vería cualquier
// persona que entre a través del enlace (sin login, misma página que
// public/galeria.html sirve para todo el mundo).
document.getElementById('openGalleryBtn').addEventListener('click', () => {
  window.open(galleryUrl || defaultGalleryUrl(), '_blank');
});
document.getElementById('s_use_gallery').addEventListener('change', (e) => {
  const linkInput = document.getElementById('s_link');
  if (e.target.checked) {
    // El enlace real (a esta foto en particular, no a la portada general)
    // solo se puede armar cuando la publicación ya tenga su id, así que se
    // muestra un texto informativo aquí; el que de verdad se guarda es el
    // marcador '__GALLERY__' (ver el envío del formulario más abajo).
    linkInput.value = 'Se generará solo: un enlace directo a esta foto en la galería';
    linkInput.disabled = true;
  } else {
    linkInput.disabled = false;
    linkInput.value = '';
  }
});
document.getElementById('b_use_gallery').addEventListener('change', (e) => {
  const linkInput = document.getElementById('b_link');
  if (e.target.checked) {
    // Igual que en el modo individual: cada línea del lote es una
    // publicación distinta, así que cada una necesita su PROPIO enlace a su
    // propia foto — por eso aquí también se usa el marcador '__GALLERY__'
    // en vez de un enlace ya resuelto.
    linkInput.value = 'Se generará solo, uno distinto por cada foto de la galería';
    linkInput.disabled = true;
  } else {
    linkInput.disabled = false;
    linkInput.value = '';
  }
});
// --- Categorías ---
async function loadCategories() {
  const res = await fetch('/api/posts/meta/categories');
  categories = await res.json();
  ['s_category', 'b_category'].forEach(id => {
    const select = document.getElementById(id);
    categories.forEach(cat => {
      const opt = document.createElement('option');
      opt.value = cat.id;
      opt.textContent = `${cat.emoji} ${cat.label}`;
      select.appendChild(opt);
    });
  });
}
function getCategoryMeta(id) {
  return categories.find(c => c.id === id) || { id, label: id || 'General', emoji: '📌' };
}
// --- Modo composer ---
document.querySelectorAll('.mode-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mode-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const mode = btn.dataset.mode;
    document.getElementById('singleForm').classList.toggle('hidden', mode !== 'single');
    document.getElementById('batchForm').classList.toggle('hidden', mode !== 'batch');
  });
});
// --- Subir foto directamente desde la PC (rellena el campo "URL de imagen") ---
document.getElementById('s_image_file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  const preview = document.getElementById('s_image_preview');
  const urlInput = document.getElementById('s_image');
  if (!file) return;
  preview.classList.remove('hidden');
  preview.textContent = 'Subiendo imagen…';
  const formData = new FormData();
  formData.append('image', file);
  try {
    const res = await fetch('/api/uploads/image', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Error al subir la imagen');
    urlInput.value = data.image_url;
    preview.innerHTML = `<img src="${data.image_url}" alt="Vista previa">`;
  } catch (err) {
    preview.textContent = 'Error: ' + err.message;
    e.target.value = '';
  }
});
// --- Igual, pero para la imagen por defecto del lote ---
document.getElementById('b_image_file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  const preview = document.getElementById('b_image_preview');
  const urlInput = document.getElementById('b_image');
  if (!file) return;
  preview.classList.remove('hidden');
  preview.textContent = 'Subiendo imagen…';
  const formData = new FormData();
  formData.append('image', file);
  try {
    const res = await fetch('/api/uploads/image', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Error al subir la imagen');
    urlInput.value = data.image_url;
    preview.innerHTML = `<img src="${data.image_url}" alt="Vista previa">`;
  } catch (err) {
    preview.textContent = 'Error: ' + err.message;
    e.target.value = '';
  }
});
// --- Publicación individual ---
document.getElementById('singleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (selectedSingle.size === 0 && selectedSingleDest.size === 0) {
    return alert('Selecciona al menos una cuenta o un destino manual.');
  }
  // El teléfono se guarda en el campo phone; el backend lo añade UNA vez al texto
  // al preparar/copiar. No lo pegamos aquí para no duplicarlo (📞 dos veces).
  const useGallerySingle = document.getElementById('s_use_gallery').checked;
  const priceVal = ((document.getElementById('s_price') || {}).value || '').trim();
  const captionVal = document.getElementById('s_caption').value || '';
  const body = {
    posts: [{
      caption: captionVal,
      image_url: document.getElementById('s_image').value || null,
      // '__GALLERY__' es un marcador: el servidor lo cambia por el enlace
      // directo a ESTA foto en particular una vez que la publicación ya
      // tiene su id (antes de guardarla, ese id todavía no existe).
      link_url: useGallerySingle ? '__GALLERY__' : (document.getElementById('s_link').value || null),
      phone: document.getElementById('s_phone').value.trim() || null,
      price: priceVal || null,
      availability: ((document.getElementById('s_availability') || {}).value) || 'disponible',
      account_ids: [...selectedSingle],
      destination_ids: [...selectedSingleDest],
      scheduled_at: new Date(document.getElementById('s_datetime').value).toISOString(),
      category: document.getElementById('s_category').value
    }]
  };
  const res = await fetch('/api/posts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (res.ok) {
    e.target.reset();
    document.getElementById('s_link').disabled = false;
    document.getElementById('s_image_preview').classList.add('hidden');
    document.getElementById('s_image_preview').innerHTML = '';
    setDefaultDatetime();
    loadQueue();
  } else {
    const err = await res.json();
    alert('Error: ' + err.error);
  }
});
// --- Publicación por lotes ---
document.getElementById('batchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (selectedBatch.size === 0 && selectedBatchDest.size === 0) {
    return alert('Selecciona al menos una cuenta o un destino manual.');
  }
  const raw = document.getElementById('b_lines').value.trim();
  if (!raw) return alert('Añade al menos una línea.');
  const useGallery = document.getElementById('b_use_gallery').checked;
  const defaultImage = document.getElementById('b_image').value.trim();
  const defaultLink = useGallery ? '__GALLERY__' : document.getElementById('b_link').value.trim();
  const defaultPhone = document.getElementById('b_phone').value.trim();
  const defaultPrice = (document.getElementById('b_price') && document.getElementById('b_price').value.trim()) || '';
  const defaultCategory = document.getElementById('b_category').value;
  const defaultDatetimeValue = document.getElementById('b_datetime').value;
  const defaultScheduledAt = defaultDatetimeValue ? new Date(defaultDatetimeValue).toISOString() : null;
  const posts = raw.split('\n').filter(l => l.trim()).map(line => {
    const [caption, image_url, when] = line.split('|').map(s => s?.trim());
    return {
      caption: caption || '',
      image_url: (image_url || defaultImage) || null,
      link_url: defaultLink || null,
      phone: defaultPhone || null,
      price: defaultPrice || null,
      account_ids: [...selectedBatch],
      destination_ids: [...selectedBatchDest],
      category: defaultCategory,
      scheduled_at: when
        ? new Date(when).toISOString()
        : (defaultScheduledAt || new Date().toISOString())
    };
  });
  const res = await fetch('/api/posts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ posts })
  });
  if (res.ok) {
    e.target.reset();
    document.getElementById('b_image_preview').classList.add('hidden');
    document.getElementById('b_image_preview').innerHTML = '';
    setDefaultDatetime();
    loadQueue();
  } else {
    const err = await res.json();
    alert('Error: ' + err.error);
  }
});
// --- Cola ---
document.getElementById('refreshQueue').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Actualizando…';
  try {
    await loadQueue(true);
  } finally {
    btn.textContent = '✓ Actualizado';
    setTimeout(() => { btn.textContent = original; btn.disabled = false; }, 900);
  }
});
let _lastQueueSnapshot = null;
async function loadQueue(force = false) {
  const res = await fetch('/api/posts');
  const fresh = await res.json();
  const snapshot = JSON.stringify(fresh);
  // Evita volver a dibujar todo (lo que recarga imágenes y hace "saltar" la
  // pantalla) cuando el refresco automático de cada 30s no trae nada nuevo
  // — solo se redibuja si de verdad cambió algo, o si se pide a la fuerza
  // (por ejemplo, al hacer clic en "Actualizar" o justo después de una acción).
  if (!force && snapshot === _lastQueueSnapshot) return;
  _lastQueueSnapshot = snapshot;
  allPosts = fresh;
  renderQueue(allPosts);
}

// La "Galería de publicaciones" del panel es independiente de la cola: usa
// la MISMA fuente que la página pública (/api/public/gallery), en vez de
// reutilizar los datos de la cola. Así, "eliminar" en la cola y "borrar" en
// esta galería son dos acciones separadas de verdad: una ya no afecta a la
// otra, que es justo lo que se pedía.
let _lastGallerySnapshot = null;
async function loadPanelGallery(force = false) {
  const res = await fetch('/api/public/gallery');
  const data = await res.json();
  const posts = data.posts || [];
  const snapshot = JSON.stringify(posts);
  if (!force && snapshot === _lastGallerySnapshot) return;
  _lastGallerySnapshot = snapshot;
  renderGalleryFilters(posts);
  renderGallery(posts);
}
function renderQueue(posts) {
  const container = document.getElementById('queueList');
  if (posts.length === 0) {
    container.innerHTML = '<p class="empty-hint">No hay publicaciones programadas.</p>';
    return;
  }
  const statusLabel = { pending: 'Programada', publishing: 'Publicando', published: 'Publicada', failed: 'Falló' };

  // Lista de carpetas ya usadas, para sugerirlas al escribir (igual que con
  // los destinos manuales).
  const folderNames = [...new Set(posts.map(p => p.folder || 'General'))];
  const datalist = document.getElementById('queue_folder_options');
  if (datalist) datalist.innerHTML = folderNames.map(f => `<option value="${escapeHtml(f)}"></option>`).join('');

  const byFolder = new Map();
  posts.forEach(p => {
    const folder = p.folder || 'General';
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder).push(p);
  });

  container.innerHTML = [...byFolder.entries()].map(([folder, items]) => `
    <details class="dest-folder" open>
      <summary>📁 ${escapeHtml(folder)} <span class="dest-folder-count">(${items.length})</span></summary>
      <div class="queue-folder-items">
        ${items.map(p => renderQueueItem(p, statusLabel)).join('')}
      </div>
    </details>
  `).join('');

  container.querySelectorAll('.queue-item-toggle').forEach(btn => {
    btn.addEventListener('click', () => toggleQueueItemCollapse(Number(btn.dataset.id)));
  });
  container.querySelectorAll('.queue-remove').forEach(btn => {
    btn.addEventListener('click', async () => {
      await fetch(`/api/posts/${btn.dataset.id}`, { method: 'DELETE' });
      loadQueue();
    });
  });
  container.querySelectorAll('.queue-checklist-toggle').forEach(btn => {
    btn.addEventListener('click', () => toggleChecklist(Number(btn.dataset.id)));
  });
  // Carpeta: se guarda sola al salir del campo (blur) o al presionar Enter,
  // sin necesidad de un botón aparte de "guardar".
  container.querySelectorAll('.queue-folder-input').forEach(input => {
    const save = async () => {
      const folder = input.value.trim() || 'General';
      if (folder === input.dataset.original) return;
      await fetch(`/api/posts/${input.dataset.id}/folder`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder })
      });
      loadQueue(true);
    };
    input.addEventListener('blur', save);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); });
  });
  // Vuelve a abrir las checklists que ya estaban abiertas antes de refrescar
  openChecklists.forEach(postId => loadChecklist(postId));
}

function renderQueueItem(p, statusLabel) {
  const accNames = p.account_ids
    .map(id => accounts.find(a => a.id === id)?.name || '—')
    .join(', ');
  const cat = getCategoryMeta(p.category);
  const isOpen = openChecklists.has(p.id);
  const isCollapsed = collapsedQueueItems.has(p.id);
  const failure = p.status === 'failed' ? failureSummary(p) : null;
  const shortCaption = [p.price ? ('Precio: ' + p.price) : '', p.phone ? ('Tel: ' + p.phone) : '', p.caption || ''].filter(Boolean).join(' · ').slice(0, 90) || '(sin texto)';
  const thumb = p.image_url
    ? `<img class="queue-thumb" src="${escapeHtml(p.image_url)}" alt="" loading="lazy" onerror="this.classList.add('queue-thumb-broken')">`
    : `<div class="queue-thumb queue-thumb-empty">🖼️</div>`;
  return `
    <div class="queue-item ${isCollapsed ? 'collapsed' : ''}" data-post-id="${p.id}">
      <div class="queue-item-head">
        <div style="display:flex;align-items:center;overflow:hidden;">
          <button class="queue-item-toggle" data-id="${p.id}" title="Contraer/expandir">${isCollapsed ? '▶' : '▼'}</button>
          ${thumb}
          <span class="queue-status status-${p.status}">${statusLabel[p.status]}</span>
        </div>
        <button class="queue-remove" data-id="${p.id}">Eliminar</button>
      </div>
      <div class="queue-item-collapsed-summary">${escapeHtml(shortCaption)} — ${new Date(p.scheduled_at).toLocaleString('es-ES')}</div>
      <div class="queue-item-body">
        <div class="queue-caption">${escapeHtml(p.caption || '(sin texto)')}</div>
        <div class="queue-meta">
          <span>${accNames || '—'}</span>
          <span class="mono">${new Date(p.scheduled_at).toLocaleString('es-ES')}</span>
        </div>
        ${failure ? `<div class="queue-error-detail">⚠️ ${escapeHtml(failure)}</div>` : ''}
        <div class="queue-row-tags">
          <div class="queue-category-tag">${cat.emoji} ${cat.label}</div>
          <label class="queue-folder-label" title="Carpeta donde se guarda esta publicación en la cola">
            📁 <input class="queue-folder-input" data-id="${p.id}" data-original="${escapeHtml(p.folder || 'General')}"
                      value="${escapeHtml(p.folder || 'General')}" list="queue_folder_options">
          </label>
        </div>
        <button class="queue-checklist-toggle" data-id="${p.id}">
          ✅ Checklist de destinos <span class="queue-checklist-progress" data-progress="${p.id}"></span>
        </button>
        <div class="checklist ${isOpen ? '' : 'hidden'}" data-checklist="${p.id}"></div>
      </div>
    </div>
  `;
}
// Guarda qué publicaciones de la cola el usuario contrajo manualmente, para
// que muchas publicaciones ya preparadas ocupen poco espacio en pantalla.
const collapsedQueueItems = new Set();
function toggleQueueItemCollapse(postId) {
  const el = document.querySelector(`.queue-item[data-post-id="${postId}"]`);
  if (!el) return;
  if (collapsedQueueItems.has(postId)) {
    collapsedQueueItems.delete(postId);
    el.classList.remove('collapsed');
    el.querySelector('.queue-item-toggle').textContent = '▼';
  } else {
    collapsedQueueItems.add(postId);
    el.classList.add('collapsed');
    el.querySelector('.queue-item-toggle').textContent = '▶';
  }
}
async function toggleChecklist(postId) {
  const box = document.querySelector(`[data-checklist="${postId}"]`);
  if (!box) return;
  if (openChecklists.has(postId)) {
    openChecklists.delete(postId);
    box.classList.add('hidden');
  } else {
    openChecklists.add(postId);
    box.classList.remove('hidden');
    await loadChecklist(postId);
  }
}
const checklistStatusLabel = { pending: 'Pendiente', done: '✅ Publicado', published: '✅ Publicado', failed: '⚠️ Falló' };
// Abre/reutiliza el navegador y deja lista la publicación en el grupo indicado.
// Compartida entre el clic individual ("🌐 Preparar en navegador" de cada fila)
// y la cola automática ("Publicar y siguiente"). Nunca hace clic en "Publicar"
// dentro de Facebook: eso lo sigue haciendo el usuario a mano en la ventana.
async function openBrowserForDestination(postId, pdId, btn) {
  if (preparingInFlight) {
    showNonBlockingNotice('Ya hay una preparación en curso. Espera a que termine antes de preparar otro grupo.');
    return false;
  }
  preparingInFlight = true;
  const originalText = btn ? btn.textContent : null;
  if (btn) { btn.disabled = true; btn.textContent = 'Abriendo navegador…'; }
  // Mientras prepara, no refrescar la checklist cada 4s (evita rarezas de UI)
  const wasOpen = openChecklists.has(Number(postId));
  let ok = false;
  try {
    const res = await fetch(`/api/posts/${postId}/destinations/${pdId}/open-browser`, { method: 'POST' });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || 'Error desconocido');
    // Facebook pidió iniciar sesión: en el servidor no hay ventana, así que se
    // abre el login remoto dentro del propio panel.
    if (result.status === 'login_required') {
      showNonBlockingNotice(result.message);
      if (result.mode === 'server') openRemoteLogin();
      return false;
    }
    activePrepared[postId] = Number(pdId);
    ok = true;
    showNonBlockingNotice(result.message);
    // Modo servidor (Railway): mostrar captura para confirmar desde el panel
    if (result.mode === 'server' && result.screenshotUrl) {
      showPrepareScreenshot(result.screenshotUrl, result.message, postId, pdId);
    }
  } catch (err) {
    showNonBlockingNotice('No se pudo preparar la publicación en el navegador:\n' + err.message);
  } finally {
    preparingInFlight = false;
    if (btn) { btn.disabled = false; btn.textContent = originalText; }
    await loadChecklist(postId);
  }
  return ok;
}

// ---- Login remoto de Facebook (servidor / Railway) ----
// El navegador del servidor no tiene ventana: aquí se ve su pantalla por capturas
// y los clics/teclas se reenvían. También permite importar cookies como alternativa.
let remoteLoginTimer = null;
async function remoteLoginCall(path, body) {
  const res = await fetch('/api/posts/browser/remote-login/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Error');
  return data;
}

async function openRemoteLogin() {
  let modal = document.getElementById('remoteLoginModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'remoteLoginModal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.88);z-index:10000;display:flex;flex-direction:column;align-items:center;gap:10px;padding:12px;overflow:auto;';
    modal.innerHTML = `
      <p id="rlStatus" style="color:#fff;margin:0;font-size:14px;text-align:center;max-width:760px;">Abriendo Facebook en el servidor…</p>
      <img id="rlImg" alt="Navegador del servidor" style="max-width:96vw;max-height:55vh;border-radius:8px;border:1px solid #444;background:#111;cursor:pointer;touch-action:manipulation;" />
      <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:center;max-width:760px;width:100%;">
        <input id="rlText" type="text" autocomplete="off" placeholder="Toca un campo en la captura y escribe aquí…" style="flex:1;min-width:200px;padding:8px;border-radius:6px;border:1px solid #555;background:#1b1b1b;color:#fff;" />
        <button type="button" class="btn btn-accent" id="rlSend">Escribir</button>
        <button type="button" class="btn btn-ghost" id="rlEnter">Enter</button>
        <button type="button" class="btn btn-ghost" id="rlTab">Tab</button>
        <button type="button" class="btn btn-ghost" id="rlBack">⌫</button>
        <button type="button" class="btn btn-ghost" id="rlUp">↑</button>
        <button type="button" class="btn btn-ghost" id="rlDown">↓</button>
        <button type="button" class="btn btn-ghost" id="rlRefresh">Actualizar</button>
        <button type="button" class="btn btn-ghost" id="rlClose">Cerrar</button>
      </div>
      <details style="color:#cbd;max-width:760px;width:100%;font-size:13px;">
        <summary style="cursor:pointer;">Alternativa: pegar cookies de Facebook (si el login te pide verificación)</summary>
        <p style="margin:8px 0;">Inicia sesión en Facebook desde tu propio navegador, copia las cookies con una extensión como <b>Cookie-Editor</b> (Export → JSON) y pégalas aquí. Deben incluir <code>c_user</code> y <code>xs</code>.</p>
        <textarea id="rlCookies" rows="4" style="width:100%;padding:8px;border-radius:6px;border:1px solid #555;background:#1b1b1b;color:#fff;" placeholder='[{"name":"c_user", ...}]'></textarea>
        <button type="button" class="btn btn-accent" id="rlImport" style="margin-top:6px;">Importar cookies</button>
      </details>`;
    document.body.appendChild(modal);
  }
  modal.style.display = 'flex';

  const img = document.getElementById('rlImg');
  const status = document.getElementById('rlStatus');
  const textInput = document.getElementById('rlText');
  let busy = false;

  const refreshShot = () => new Promise((resolve) => {
    img.onload = img.onerror = () => resolve();
    img.src = '/api/posts/browser/remote-login/screenshot?t=' + Date.now();
  });
  const act = async (fn) => {
    if (busy) return;
    busy = true;
    try { await fn(); await new Promise(r => setTimeout(r, 700)); await refreshShot(); }
    catch (err) { status.textContent = 'Error: ' + err.message; }
    finally { busy = false; }
  };
  const stop = () => { if (remoteLoginTimer) { clearInterval(remoteLoginTimer); remoteLoginTimer = null; } };
  const finish = async () => {
    stop();
    await remoteLoginCall('close').catch(() => {});
    modal.style.display = 'none';
  };

  img.onclick = (e) => {
    const r = img.getBoundingClientRect();
    const x = (e.clientX - r.left) * (img.naturalWidth || 1280) / r.width;
    const y = (e.clientY - r.top) * (img.naturalHeight || 900) / r.height;
    act(() => remoteLoginCall('click', { x, y }));
  };
  img.onwheel = (e) => { e.preventDefault(); act(() => remoteLoginCall('scroll', { deltaY: e.deltaY })); };
  document.getElementById('rlSend').onclick = () => {
    const text = textInput.value;
    if (!text) return;
    textInput.value = '';
    act(() => remoteLoginCall('type', { text }));
  };
  textInput.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('rlSend').click(); } };
  document.getElementById('rlEnter').onclick = () => act(() => remoteLoginCall('key', { key: 'Enter' }));
  document.getElementById('rlTab').onclick = () => act(() => remoteLoginCall('key', { key: 'Tab' }));
  document.getElementById('rlBack').onclick = () => act(() => remoteLoginCall('key', { key: 'Backspace' }));
  document.getElementById('rlUp').onclick = () => act(() => remoteLoginCall('scroll', { deltaY: -400 }));
  document.getElementById('rlDown').onclick = () => act(() => remoteLoginCall('scroll', { deltaY: 400 }));
  document.getElementById('rlRefresh').onclick = () => act(async () => {});
  document.getElementById('rlClose').onclick = finish;
  document.getElementById('rlImport').onclick = async () => {
    const btn = document.getElementById('rlImport');
    btn.disabled = true;
    try {
      const res = await fetch('/api/posts/browser/import-cookies', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookies: document.getElementById('rlCookies').value })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'No se pudieron importar las cookies.');
      document.getElementById('rlCookies').value = '';
      status.textContent = '✅ ' + data.message;
      setTimeout(finish, 1500);
    } catch (err) {
      status.textContent = 'Error: ' + err.message;
    } finally { btn.disabled = false; }
  };

  try {
    const state = await remoteLoginCall('start');
    if (state.loggedIn) {
      status.textContent = '✅ Ya hay una sesión de Facebook guardada en el servidor.';
    } else {
      status.textContent = 'Toca el campo de correo en la captura, escribe abajo y pulsa «Escribir»; luego la contraseña y Enter.';
    }
    await refreshShot();
  } catch (err) {
    status.textContent = 'No se pudo abrir el navegador del servidor: ' + err.message;
    return;
  }

  stop();
  remoteLoginTimer = setInterval(async () => {
    if (modal.style.display === 'none') return stop();
    try {
      const res = await fetch('/api/posts/browser/remote-login/state');
      const st = await res.json();
      if (st.loggedIn) {
        status.textContent = '✅ Sesión iniciada. Ya puedes cerrar esta ventana y usar «Preparar en navegador».';
        stop();
        setTimeout(finish, 2500);
      } else if (!busy) {
        refreshShot();
      }
    } catch (_) {}
  }, 3000);
}

// Muestra la captura de la preparación hecha en el servidor (Railway).
// Flujo igual que en PC: revisas → publicas en Facebook → "Publicar y siguiente".
function showPrepareScreenshot(url, message, postId, pdId) {
  let modal = document.getElementById('prepareShotModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'prepareShotModal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.85);z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:16px;gap:12px;';
    modal.innerHTML = `
      <p id="prepareShotMsg" style="color:#fff;max-width:720px;text-align:center;margin:0;font-size:14px;line-height:1.45;"></p>
      <img id="prepareShotImg" alt="Captura de preparación" style="max-width:95vw;max-height:60vh;border-radius:8px;border:1px solid #333;background:#111;" />
      <p style="color:#9aa;font-size:12px;margin:0;text-align:center;max-width:640px;">
        1) Revisa la captura · 2) Abre Facebook y publica · 3) Vuelve y pulsa <b>Publicar y siguiente</b>
      </p>
      <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;">
        <button type="button" id="prepareShotNext" class="btn btn-accent">Publicar y siguiente</button>
        <button type="button" id="prepareShotDone" class="btn btn-ghost">Solo marcar publicado</button>
        <button type="button" id="prepareShotRetry" class="btn btn-ghost">Reintentar este grupo</button>
        <button type="button" id="prepareShotClose" class="btn btn-ghost">Cerrar</button>
      </div>
    `;
    document.body.appendChild(modal);
  }
  const img = document.getElementById('prepareShotImg');
  const msg = document.getElementById('prepareShotMsg');
  img.src = url + '?t=' + Date.now();
  msg.textContent = message || 'Grupo preparado. Revisa la captura, publica en Facebook y luego pulsa Publicar y siguiente.';
  modal.style.display = 'flex';

  const nextBtn = document.getElementById('prepareShotNext');
  const doneBtn = document.getElementById('prepareShotDone');
  const retryBtn = document.getElementById('prepareShotRetry');
  const closeBtn = document.getElementById('prepareShotClose');

  const close = () => { modal.style.display = 'none'; };

  // Igual que "Publicar y siguiente" / Alt+P en la versión PC
  nextBtn.onclick = async () => {
    nextBtn.disabled = true;
    nextBtn.textContent = 'Preparando siguiente…';
    try {
      await fetch(`/api/posts/${postId}/destinations/${pdId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checked: true })
      });
      delete activePrepared[postId];
      const res = await fetch(`/api/posts/${postId}/destinations`);
      const data = res.ok ? await res.json() : { items: [] };
      const next = data.items.find(it =>
        it.kind === 'manual' && it.platform === 'grupo_facebook' && it.status === 'pending'
      );
      await loadChecklist(postId);
      close();
      if (!next) {
        alert('¡Listo! Ya no quedan más grupos pendientes en esta publicación.');
        return;
      }
      // Prepara automáticamente el siguiente (igual que en PC)
      await openBrowserForDestination(postId, next.id);
    } catch (err) {
      alert('Error al continuar: ' + (err.message || err));
    } finally {
      nextBtn.disabled = false;
      nextBtn.textContent = 'Publicar y siguiente';
    }
  };

  doneBtn.onclick = async () => {
    try {
      await fetch(`/api/posts/${postId}/destinations/${pdId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checked: true })
      });
      delete activePrepared[postId];
      await loadChecklist(postId);
    } catch (_) {}
    close();
  };

  retryBtn.onclick = async () => {
    close();
    await openBrowserForDestination(postId, pdId);
  };

  closeBtn.onclick = close;
}

// Marca como publicado el grupo que quedó preparado en el navegador (el que
// tiene el 👉) y, si quedan más grupos pendientes, prepara automáticamente el
// siguiente en la misma ventana. Tu única acción por grupo sigue siendo:
// mirar la ventana → clic en "Publicar" dentro de Facebook → aquí, "Publicar
// y siguiente" (botón o Alt+P) para saltar al que sigue.
async function publishAndNext(postId) {
  const pdId = activePrepared[postId];
  if (!pdId) {
    alert('Primero prepara un grupo con "🌐 Preparar en navegador" (o revisa la ventana: puede que aún no haya terminado).');
    return;
  }
  await fetch(`/api/posts/${postId}/destinations/${pdId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ checked: true })
  });
  delete activePrepared[postId];
  const res = await fetch(`/api/posts/${postId}/destinations`);
  const data = res.ok ? await res.json() : { items: [] };
  const next = data.items.find(it =>
    it.kind === 'manual' && it.platform === 'grupo_facebook' && it.status === 'pending'
  );
  await loadChecklist(postId);
  if (!next) {
    alert('¡Listo! Ya no quedan más grupos pendientes en esta publicación.');
    return;
  }
  await openBrowserForDestination(postId, next.id);
}
// Atajo de teclado Alt+P: hace lo mismo que el botón "Publicar y siguiente",
// para no tener que soltar el teclado/ratón entre grupo y grupo. Actúa sobre
// la publicación cuya checklist esté abierta y tenga un grupo recién
// preparado; si hay varias, usa la primera que encuentre.
document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.key.toLowerCase() !== 'p') return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;
  const readyPostId = Object.keys(activePrepared).find(pid => openChecklists.has(Number(pid)) && activePrepared[pid]);
  if (!readyPostId) return;
  e.preventDefault();
  publishAndNext(Number(readyPostId));
});
async function loadChecklist(postId) {
  const box = document.querySelector(`[data-checklist="${postId}"]`);
  const progressEl = document.querySelector(`[data-progress="${postId}"]`);
  if (!box) return;
  const res = await fetch(`/api/posts/${postId}/destinations`);
  if (!res.ok) return;
  const data = await res.json();
  const doneCount = data.items.filter(it => it.status === 'done' || it.status === 'published').length;
  if (progressEl) progressEl.textContent = `(${doneCount}/${data.items.length})`;
  if (data.items.length === 0) {
    box.innerHTML = '<p class="empty-hint">Sin destinos en esta publicación.</p>';
    return;
  }
  const copyRow = `
    <div class="checklist-copy">
      <span>📋 Texto listo para copiar</span>
      <button class="btn btn-ghost" data-copy="${postId}">Copiar texto</button>
    </div>
    <div class="checklist-copy">
      <span>🔑 ¿Facebook te pide iniciar sesión o dice "datos incorrectos" en la ventana automatizada?</span>
      <button class="btn btn-ghost chrome-import-btn">Importar sesión desde mi Chrome</button>
    </div>
    <div class="checklist-copy">
      <span>🔄 ¿Quieres reutilizar esta publicación en los grupos otra vez?</span>
      <button class="btn btn-ghost checklist-reset-btn" data-post="${postId}">Reiniciar todos los grupos</button>
    </div>`;
  // Fila de la cola: solo aparece si hay grupos de Facebook pendientes en esta
  // publicación. Muestra cuántos quedan y el botón/atajo para encadenar el
  // siguiente sin tener que ir a buscar manualmente el botón de cada fila.
  const pendingGroups = data.items.filter(it =>
    it.kind === 'manual' && it.platform === 'grupo_facebook' && it.status === 'pending'
  );
  const hasActive = activePrepared[postId] && pendingGroups.some(it => it.id === activePrepared[postId]);
  const queueRow = pendingGroups.length > 0 ? `
    <div class="checklist-copy checklist-queue" data-queue="${postId}">
      <span>📬 Grupos pendientes: ${pendingGroups.length}${hasActive ? ' — hay uno listo en el navegador. Publica en Facebook y el siguiente se prepara solo.' : ''}</span>
      <button class="btn btn-accent checklist-next-btn" data-post="${postId}" ${hasActive ? '' : 'disabled'}>
        ▶ Saltar al siguiente <kbd>Alt+P</kbd>
      </button>
    </div>` : '';
  const itemsHtml = data.items.map(it => {
    const isManual = it.kind === 'manual';
    const checked = it.status === 'done' || it.status === 'published';
    const isActiveGroup = it.id === activePrepared[postId];
    return `
      <div class="checklist-item checklist-${it.status}${isActiveGroup ? ' checklist-active' : ''}">
        ${isManual ? `<input type="checkbox" class="checklist-check" data-pd="${it.id}" data-post="${postId}" ${checked ? 'checked' : ''}>` : ''}
        <span class="checklist-item-label">${escapeHtml(it.label)}${isManual && it.has_webhook ? ' ⚡' : ''}${isActiveGroup ? ' 👉' : ''}</span>
        ${isManual && it.url ? `<button class="checklist-open-btn" data-url="${it.url}">Abrir</button>` : ''}
        ${isManual && it.platform === 'grupo_facebook' ? `<button class="checklist-browser-btn" data-post="${postId}" data-pd="${it.id}">🌐 Preparar en navegador</button>` : ''}
        <span class="checklist-item-status">${isManual ? checklistStatusLabel[it.status] : (statusLabelForAccount(it.status))}</span>
        ${isManual ? `<button class="checklist-remove-dest-btn" data-post="${postId}" data-pd="${it.id}" title="Quitar este grupo de la publicación">❌</button>` : ''}
      </div>
    `;
  }).join('');
  // Grupos guardados en "Destinos manuales" que esta publicación TODAVÍA no
  // tiene, para poder agregarlos sin crear una publicación nueva.
  const linkedDestIds = new Set(data.items.filter(it => it.kind === 'manual').map(it => it.destination_id).filter(Boolean));
  const availableToAdd = destinations.filter(d => !linkedDestIds.has(d.id));
  // Restaura la selección pendiente (si sigue siendo válida) para que el
  // refresco automático de cada 4s no borre lo que el usuario acaba de elegir.
  const pendingId = pendingAddDest[postId];
  const stillValid = pendingId && availableToAdd.some(d => String(d.id) === String(pendingId));
  if (pendingId && !stillValid) delete pendingAddDest[postId];
  const selectedPending = stillValid ? String(pendingId) : '';
  const addRow = `
    <div class="checklist-copy checklist-add-dest">
      <select class="checklist-add-dest-select" data-post="${postId}">
        <option value="">${availableToAdd.length === 0 ? '(ya están todos agregados)' : '+ Elegir grupo para agregar…'}</option>
        ${availableToAdd.map(d => `<option value="${d.id}" ${String(d.id) === selectedPending ? 'selected' : ''}>${escapeHtml(d.name)}</option>`).join('')}
      </select>
      <button class="btn btn-ghost checklist-add-dest-btn" data-post="${postId}" ${availableToAdd.length === 0 ? 'disabled' : ''}>Agregar grupo</button>
    </div>`;
  box.innerHTML = copyRow + queueRow + itemsHtml + addRow;
  box.querySelector('[data-copy]')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(data.copy_text);
      alert('Texto copiado al portapapeles.');
    } catch {
      alert('No se pudo copiar automáticamente. Cópialo manualmente:\n\n' + data.copy_text);
    }
  });
  box.querySelectorAll('.checklist-open-btn').forEach(btn => {
    btn.addEventListener('click', () => window.open(btn.dataset.url, '_blank'));
  });
  box.querySelector('.chrome-import-btn')?.addEventListener('click', async () => {
    const btn = box.querySelector('.chrome-import-btn');
    btn.disabled = true;
    try {
      // En el servidor (Railway) no existe un Chrome local del que importar:
      // se usa el login remoto dentro del panel.
      const modeRes = await fetch('/api/posts/browser/mode').then(r => r.json()).catch(() => ({}));
      if (modeRes.server) { openRemoteLogin(); return; }
      const res = await fetch('/api/posts/browser/chrome-profiles');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'No se pudieron detectar los perfiles de Chrome.');
      let profileFolder = 'Default';
      if (data.profiles.length > 1) {
        const list = data.profiles.map((p, i) => `${i + 1}) ${p.name}`).join('\n');
        const choice = prompt(
          `Se encontraron varios perfiles de Chrome. Escribe el número del que usas para Facebook:\n\n${list}`,
          '1'
        );
        const idx = parseInt(choice, 10) - 1;
        if (isNaN(idx) || !data.profiles[idx]) return; // el usuario canceló o escribió algo inválido
        profileFolder = data.profiles[idx].folder;
      } else if (data.profiles.length === 1) {
        profileFolder = data.profiles[0].folder;
      }
      if (!confirm(
        'Antes de continuar, CIERRA TODAS las ventanas de Google Chrome (el de uso normal, no el que abre esta app). ' +
        '¿Ya las cerraste y quieres importar la sesión ahora?'
      )) return;
      btn.textContent = 'Importando…';
      const importRes = await fetch('/api/posts/browser/import-chrome-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileFolder })
      });
      const importData = await importRes.json();
      if (!importRes.ok) throw new Error(importData.error || 'No se pudo importar la sesión.');
      alert(importData.message);
    } catch (err) {
      alert('No se pudo importar la sesión de Chrome:\n' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Importar sesión desde mi Chrome';
    }
  });
  box.querySelectorAll('.checklist-browser-btn').forEach(btn => {
    btn.addEventListener('click', () => openBrowserForDestination(btn.dataset.post, btn.dataset.pd, btn));
  });
  box.querySelector('.checklist-next-btn')?.addEventListener('click', () => publishAndNext(postId));
  box.querySelector('.checklist-reset-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const manualIds = data.items.filter(it => it.kind === 'manual').map(it => it.id);
    if (manualIds.length === 0) return;
    if (!confirm(`¿Desmarcar los ${manualIds.length} grupos de esta publicación para volver a prepararlos?`)) return;
    btn.disabled = true;
    btn.textContent = 'Reiniciando…';
    try {
      await Promise.all(manualIds.map(pdId =>
        fetch(`/api/posts/${postId}/destinations/${pdId}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ checked: false })
        })
      ));
    } finally {
      activePrepared[postId] = null;
      loadChecklist(postId);
    }
  });
  box.querySelectorAll('.checklist-check').forEach(checkbox => {
    checkbox.addEventListener('change', async (e) => {
      const pdId = e.target.dataset.pd;
      const pId = e.target.dataset.post;
      await fetch(`/api/posts/${pId}/destinations/${pdId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checked: e.target.checked })
      });
      loadChecklist(postId); // se guarda solo, sin botón aparte — refresca estado al instante
    });
  });
  box.querySelectorAll('.checklist-remove-dest-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('¿Quitar este grupo de la publicación?')) return;
      await fetch(`/api/posts/${btn.dataset.post}/destinations/${btn.dataset.pd}`, { method: 'DELETE' });
      loadChecklist(postId);
    });
  });
  // Guarda la selección del desplegable en memoria para que sobreviva al
  // re-render de loadChecklist (cada 4s o al refrescar la cola).
  // Mientras el usuario abre/elige en el select, marca la checklist como
  // "picking" para que el intervalo de 4s no destruya la ventanita abierta.
  const addSelect = box.querySelector('.checklist-add-dest-select');
  if (addSelect) {
    const markPicking = () => { box.dataset.pickingDest = '1'; };
    const clearPickingSoon = () => {
      // Pequeña demora por si el change llega justo al cerrar el desplegable
      setTimeout(() => {
        if (document.activeElement !== addSelect) {
          delete box.dataset.pickingDest;
        }
      }, 300);
    };
    addSelect.addEventListener('mousedown', markPicking);
    addSelect.addEventListener('focus', markPicking);
    addSelect.addEventListener('blur', clearPickingSoon);
    addSelect.addEventListener('change', () => {
      const val = addSelect.value;
      if (val) pendingAddDest[postId] = val;
      else delete pendingAddDest[postId];
      clearPickingSoon();
    });
  }
  box.querySelector('.checklist-add-dest-btn')?.addEventListener('click', async () => {
    const select = box.querySelector('.checklist-add-dest-select');
    const destinationId = select.value || pendingAddDest[postId];
    if (!destinationId) return;
    const btn = box.querySelector('.checklist-add-dest-btn');
    btn.disabled = true;
    try {
      const res = await fetch(`/api/posts/${postId}/destinations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destination_ids: [Number(destinationId)] })
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || 'No se pudo agregar el grupo.');
      delete pendingAddDest[postId];
    } catch (err) {
      alert(err.message);
    } finally {
      loadChecklist(postId);
    }
  });
}
function statusLabelForAccount(status) {
  return { pending: 'Pendiente', published: '✅ Publicada', failed: '⚠️ Falló' }[status] || status;
}
// --- Galería visual ---
document.getElementById('refreshGallery').addEventListener('click', () => loadPanelGallery(true));
function renderGalleryFilters(posts) {
  const withImage = posts.filter(p => p.image_url && !p.hidden_from_gallery && p.status === 'published');
  const container = document.getElementById('galleryFilters');
  const counts = {};
  withImage.forEach(p => { counts[p.category] = (counts[p.category] || 0) + 1; });
  const chips = [{ id: 'all', label: 'Todas', emoji: '🗂️', count: withImage.length }]
    .concat(
      categories
        .filter(c => counts[c.id])
        .map(c => ({ ...c, count: counts[c.id] }))
    );
  if (withImage.length === 0) {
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
let _galleryViewList = [];
let _galleryLbIndex = 0;

function ensureGalleryLightbox() {
  if (document.getElementById('panelGalleryLightbox')) return;
  const lb = document.createElement('div');
  lb.id = 'panelGalleryLightbox';
  lb.className = 'g-lightbox';
  lb.innerHTML = `
    <div class="g-lightbox-inner">
      <button type="button" class="g-lightbox-close" aria-label="Cerrar">×</button>
      <button type="button" class="g-lightbox-nav prev" aria-label="Anterior">‹</button>
      <button type="button" class="g-lightbox-nav next" aria-label="Siguiente">›</button>
      <div class="g-lightbox-img-wrap"><img src="" alt=""></div>
      <div class="g-lightbox-meta">
        <div class="g-lb-caption"></div>
        <div class="g-lb-row">
          <span class="g-lb-cat"></span>
          <span class="g-lb-date"></span>
          <span class="g-lb-status"></span>
        </div>
      </div>
    </div>`;
  document.body.appendChild(lb);
  lb.querySelector('.g-lightbox-close').addEventListener('click', closePanelGalleryLightbox);
  lb.querySelector('.g-lightbox-nav.prev').addEventListener('click', () => openPanelGalleryLightbox(_galleryLbIndex - 1));
  lb.querySelector('.g-lightbox-nav.next').addEventListener('click', () => openPanelGalleryLightbox(_galleryLbIndex + 1));
  lb.addEventListener('click', e => { if (e.target === lb) closePanelGalleryLightbox(); });
  document.addEventListener('keydown', e => {
    if (!lb.classList.contains('open')) return;
    if (e.key === 'Escape') closePanelGalleryLightbox();
    if (e.key === 'ArrowLeft') openPanelGalleryLightbox(_galleryLbIndex - 1);
    if (e.key === 'ArrowRight') openPanelGalleryLightbox(_galleryLbIndex + 1);
  });
}

function openPanelGalleryLightbox(index) {
  if (!_galleryViewList.length) return;
  ensureGalleryLightbox();
  const lb = document.getElementById('panelGalleryLightbox');
  _galleryLbIndex = (index + _galleryViewList.length) % _galleryViewList.length;
  const p = _galleryViewList[_galleryLbIndex];
  const cat = getCategoryMeta(p.category);
  const statusLabel = { pending: 'Programada', publishing: 'Publicando', published: 'Publicada', failed: 'Falló' };
  lb.querySelector('.g-lightbox-img-wrap img').src = p.image_url;
  lb.querySelector('.g-lb-caption').textContent = p.caption || '(sin texto)';
  lb.querySelector('.g-lb-cat').textContent = `${cat.emoji} ${cat.label}`;
  lb.querySelector('.g-lb-date').textContent = new Date(p.scheduled_at).toLocaleString('es-ES');
  lb.querySelector('.g-lb-status').textContent = statusLabel[p.status] || p.status;
  lb.classList.add('open');
  document.body.style.overflow = 'hidden';
}

function closePanelGalleryLightbox() {
  const lb = document.getElementById('panelGalleryLightbox');
  if (!lb) return;
  lb.classList.remove('open');
  document.body.style.overflow = '';
}

function renderGallery(posts) {
  ensureGalleryLightbox();
  const grid = document.getElementById('galleryGrid');
  const withImage = posts.filter(p => p.image_url && !p.hidden_from_gallery && p.status === 'published');
  const filtered = galleryFilter === 'all'
    ? withImage
    : withImage.filter(p => p.category === galleryFilter);
  _galleryViewList = filtered;
  if (withImage.length === 0) {
    grid.innerHTML = '<p class="empty-hint">Aún no hay publicaciones con imagen para mostrar en la galería.</p>';
    return;
  }
  if (filtered.length === 0) {
    grid.innerHTML = '<p class="empty-hint">No hay publicaciones en esta categoría.</p>';
    return;
  }
  const statusLabel = { pending: 'Programada', publishing: 'Publicando', published: 'Publicada', failed: 'Falló' };
  grid.innerHTML = filtered.map((p, i) => {
    const cat = getCategoryMeta(p.category);
    return `
      <div class="gallery-item status-border-${p.status}" data-g-index="${i}" data-post-id="${p.id}" role="button" tabindex="0">
        <img src="${p.image_url}" alt="" loading="lazy" onerror="this.parentElement.classList.add('img-broken')">
        <div class="gallery-cat-badge">${cat.emoji} ${cat.label}</div>
        <span class="gallery-status gallery-status-${p.status}">${statusLabel[p.status]}</span>
        <button type="button" class="gallery-delete-btn" data-del-id="${p.id}" title="Borrar de la galería">🗑️</button>
        <div class="gallery-overlay">
          <div class="gallery-caption">${escapeHtml(p.caption || '(sin texto)')}</div>
          <div class="gallery-date mono">${new Date(p.scheduled_at).toLocaleString('es-ES')}</div>
        </div>
      </div>
    `;
  }).join('');
  grid.querySelectorAll('.gallery-item').forEach(card => {
    const open = () => openPanelGalleryLightbox(Number(card.dataset.gIndex));
    card.addEventListener('click', open);
    card.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
  // Botón de borrar: saca la foto de la galería (pública y del panel) sin
  // tocar la publicación en sí (sigue en la cola tal cual, si seguía ahí).
  // Solo existe aquí dentro del panel, con sesión iniciada — la página
  // pública galeria.html nunca tiene esta opción.
  grid.querySelectorAll('.gallery-delete-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm('¿Borrar esta foto de la galería? Ya no se verá ni en el panel ni en el enlace público (la publicación en sí no se borra).')) return;
      try {
        await fetch(`/api/posts/${btn.dataset.delId}/gallery`, { method: 'DELETE' });
        loadPanelGallery(true);
      } catch (_) {
        alert('No se pudo borrar la foto de la galería. Intenta de nuevo.');
      }
    });
  });
}
// Antes, cuando una publicación fallaba, el panel solo mostraba la palabra
// "Falló" sin decir por qué — el motivo real quedaba guardado en la base de
// datos (columna `result`) pero nunca se mostraba en ningún lado. Esta
// función lo traduce a un mensaje legible para mostrarlo directamente en la
// tarjeta de la publicación.
function failureSummary(p) {
  if (!p.result) return 'No se guardó ningún detalle del error (puede ser una publicación antigua de antes de este cambio).';
  let parsed;
  try {
    parsed = JSON.parse(p.result);
  } catch (_) {
    return 'No se pudo leer el detalle del error guardado.';
  }
  if (parsed.error) return parsed.error;
  const failedEntries = Object.values(parsed).filter(r => r && r.ok === false);
  if (failedEntries.length > 0) {
    return failedEntries.map(r => `${r.name || 'Cuenta'}: ${r.error || 'error desconocido'}`).join(' · ');
  }
  return 'No se encontró un motivo específico en el detalle guardado.';
}
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
// --- Fecha y hora automáticas ---
// Antes había que elegir la fecha/hora a mano cada vez, incluso para publicar
// "ya mismo". Ahora el campo se rellena solo con la hora actual (+5 minutos,
// para dar margen) al abrir el panel y cada vez que se programa una
// publicación. Si quieres programarla para más tarde, simplemente cambias el
// valor — esto solo evita tener que rellenarlo desde cero cada vez.
function defaultDatetimeLocalValue(offsetMinutes = 5) {
  const d = new Date(Date.now() + offsetMinutes * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function setDefaultDatetime() {
  const single = document.getElementById('s_datetime');
  if (single) single.value = defaultDatetimeLocalValue();
  const batch = document.getElementById('b_datetime');
  if (batch) batch.value = defaultDatetimeLocalValue();
}
// --- Init ---
setDefaultDatetime();
loadGalleryUrl();
loadAutoPublishSetting();
loadBrowserWindowMode();
loadBrowserPinTopmost();
loadCategories().then(async () => {
  await loadComposerVisibleFolders();
  loadAccounts();
  loadDestinations();
  loadQueue();
  loadPanelGallery();
});

// Campo teléfono de contacto de la galería (solo admin; visible en galeria.html)
(function setupGalleryPhoneField() {
  const form = document.getElementById('galleryUrlForm');
  if (!form || document.getElementById('gallery_phone_input')) return;
  const wrap = document.createElement('div');
  wrap.className = 'gallery-url-form';
  wrap.style.marginTop = '10px';
  wrap.innerHTML = `
    <label class="field-label">📞 Teléfono de contacto (solo tú puedes cambiarlo; se muestra en la galería pública y es clicable)</label>
    <div class="gallery-url-row">
      <input id="gallery_phone_input" type="tel" placeholder="Ej: +53 5 5555555" autocomplete="tel">
      <button type="button" class="btn btn-ghost" id="gallery_phone_save">Guardar</button>
    </div>
    <p class="hint">Los visitantes verán este número y podrán tocar para llamar. No pueden editarlo.</p>
  `;
  form.insertAdjacentElement('afterend', wrap);
  document.getElementById('gallery_phone_save').addEventListener('click', async () => {
    const phone = document.getElementById('gallery_phone_input').value.trim();
    try {
      const res = await fetch('/api/settings/gallery-phone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gallery_phone: phone, phone })
      });
      if (!res.ok) {
        // Fallback: algunos backends guardan settings genéricos
        const res2 = await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gallery_phone: phone })
        });
        if (!res2.ok) throw new Error('No se pudo guardar. Puede hacer falta la ruta /api/settings/gallery-phone en el servidor.');
      }
      alert('Teléfono de la galería guardado. Los visitantes ya pueden verlo y llamarte.');
    } catch (err) {
      alert(err.message || String(err));
    }
  });
  loadGalleryPhone();
})();

setInterval(loadQueue, 30000);
setInterval(loadPanelGallery, 30000);
