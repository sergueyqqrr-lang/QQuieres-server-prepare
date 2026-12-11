const path = require('path');
const fs = require('fs');
const os = require('os');
const fetch = require('node-fetch');
const { execSync, spawnSync } = require('child_process');

let chromium = null;
try {
  ({ chromium } = require('playwright'));
} catch (err) {
  // Playwright no está instalado todavía — se avisa de forma clara al usar la función.
}

// true cuando corre en Railway / servidor sin pantalla.
// Se activa automáticamente si existe RAILWAY_ENVIRONMENT o si
// FORCE_SERVER_BROWSER=1. En ese modo: headless + capturas.
const IS_SERVER_MODE = !!(
  process.env.RAILWAY_ENVIRONMENT ||
  process.env.RAILWAY_PROJECT_ID ||
  process.env.FORCE_SERVER_BROWSER === '1'
);

// Perfil de navegador persistente: aquí queda guardada la sesión de Facebook
// (cookies, login) entre una ejecución y otra, para no pedir el login cada vez.
// En Railway conviene montar un Volume en esta ruta para no perder la sesión.
const PROFILE_DIR = process.env.BROWSER_PROFILE_DIR
  || path.join(__dirname, '..', '.browser-profile');

// Carpeta donde se guardan capturas de pantalla (errores y preparación lista).
// En modo servidor estas capturas se sirven al móvil/PC para confirmar.
const DEBUG_DIR = path.join(__dirname, '..', 'debug-screenshots');
const PREPARE_SHOTS_DIR = path.join(__dirname, '..', 'public', 'prepare-shots');

for (const dir of [DEBUG_DIR, PREPARE_SHOTS_DIR, PROFILE_DIR]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
}

let contextPromise = null;

// Solo una preparación a la vez. Si se lanzan dos (doble clic, encadenado
// automático + botón, etc.), la segunda espera a que termine la primera.
// Sin esto, dos pestañas compiten por el portapapeles y el foco: una se queda
// solo con la foto y la otra solo con el texto.
let prepareLock = Promise.resolve();
async function withPrepareLock(fn) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const prev = prepareLock;
  prepareLock = prev.then(() => gate);
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}


// Reutiliza el mismo contexto de navegador (y por tanto la misma sesión) mientras
// el servidor esté corriendo, en lugar de abrir una ventana nueva por cada publicación.
// Si el usuario cierra la ventana de Chrome manualmente, el contexto queda "muerto":
// aquí se detecta ese cierre para descartarlo y abrir uno nuevo la próxima vez.
async function getContext() {
  if (!chromium) {
    throw new Error('Playwright no está instalado. Corre "npm install".');
  }
  if (!contextPromise) {
    if (IS_SERVER_MODE) {
      // Railway / servidor: Chromium headless (sin pantalla).
      // No usa channel:'chrome' porque en el contenedor no hay Chrome del sistema.
      console.log('[browser] Modo SERVIDOR (headless) — perfil:', PROFILE_DIR);
      contextPromise = chromium.launchPersistentContext(PROFILE_DIR, {
        headless: true,
        viewport: { width: 1280, height: 900 },
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--window-size=1280,900'
        ]
      });
    } else {
      // PC local: Chrome visible como siempre.
      console.log('[browser] Modo LOCAL (visible) — perfil:', PROFILE_DIR);
      contextPromise = chromium.launchPersistentContext(PROFILE_DIR, {
        headless: false,
        viewport: null,
        channel: 'chrome',
        args: ['--start-maximized']
      });
    }
    contextPromise.then(ctx => {
      ctx.on('close', () => { contextPromise = null; });
    }).catch(() => { contextPromise = null; });
  }
  try {
    return await contextPromise;
  } catch (err) {
    // El lanzamiento falló (por ejemplo, se cerró a medias): se descarta para
    // reintentar limpio la próxima vez, en vez de quedar atascado con un error.
    contextPromise = null;
    throw err;
  }
}

async function getFreshPage(context) {
  try {
    return await context.newPage();
  } catch (err) {
    // El contexto anterior ya no servía (por ejemplo, cerraste la ventana a mano):
    // se descarta y se abre uno nuevo, un solo reintento.
    contextPromise = null;
    const freshContext = await getContext();
    return freshContext.newPage();
  }
}

// Controla el tamaño/posición de la ventana de Chrome cuando la publicación ya
// quedó lista, según la preferencia guardada por el usuario en el panel:
//   - 'normal'     : maximizada (comportamiento de siempre).
//   - 'fullscreen' : pantalla completa (sin bordes ni pestañas).
//   - 'mini'       : ventana pequeña en la esquina superior derecha, para
//                    poder seguir viendo y usando el panel sin que estorbe.
// Se usa el protocolo CDP directamente porque Playwright no expone un método
// de alto nivel para mover/redimensionar la ventana del sistema operativo.
// Si algo falla (navegador distinto de Chromium, permisos, etc.) simplemente
// se ignora: la ventana se queda como estaba, sin romper el resto del flujo.
async function applyWindowMode(page, mode = 'normal') {
  try {
    const cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');

    // Chrome no permite pasar directamente de "maximizada"/"pantalla completa" a
    // otro estado sin antes volver a "normal" — se hace siempre como paso previo.
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {});

    if (mode === 'fullscreen') {
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } });
    } else if (mode === 'mini') {
      const screen = await page.evaluate(() => ({
        width: window.screen.availWidth || window.screen.width,
        height: window.screen.availHeight || window.screen.height
      })).catch(() => ({ width: 1366, height: 768 }));
      const width = 420;
      const height = 560;
      const left = Math.max(0, screen.width - width - 24);
      const top = 24;
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal', left, top, width, height } });
    } else {
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
    }
  } catch (err) {
    // Se ignora a propósito: ver comentario arriba.
  }
}

// Bloque de PowerShell compartido: ubica el proceso de Chrome que es EL
// NAVEGADOR de esta app (no una pestaña cualquiera) y guarda su handle de
// ventana (HWND) en $hwnd.
//
// Por qué ya no se busca por título de la ventana/pestaña: fallaba de forma
// intermitente porque el título cambia todo el tiempo (según la página en la
// que esté la pestaña activa), y con varias ventanas de Chrome abiertas en la
// misma PC (la del usuario + la de esta app) un `-like` por título es
// ambiguo. En cambio, esta app lanza su Chrome con un perfil propio
// (`--user-data-dir=<ruta única de esta app>`), así que se busca el proceso
// chrome.exe cuya línea de comando contenga esa ruta exacta — eso identifica
// sin ambigüedad la ventana correcta, sin importar qué esté mostrando.
// Se descartan además los subprocesos internos de Chrome (`--type=...`,
// usados por las pestañas, GPU, red, etc.), porque solo el proceso "raíz"
// (el que no tiene `--type=`) es dueño de la ventana visible.
function chromeWindowLocatorPs(profileDir) {
  const safeProfileDir = profileDir.replace(/'/g, "''");
  return `
$profileDir = '${safeProfileDir}'
$match = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=' -and $_.CommandLine.ToLower().Contains($profileDir.ToLower()) } |
  Select-Object -First 1
$hwnd = [IntPtr]::Zero
if ($match) {
  $proc = Get-Process -Id $match.ProcessId -ErrorAction SilentlyContinue
  if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) { $hwnd = $proc.MainWindowHandle }
}
`;
}

// Corre un script de PowerShell y guarda su salida (y cualquier error) en un
// log, en vez de tragárselo en silencio como antes. Así, si el fijado/foco
// sigue sin funcionar en una PC concreta, se puede abrir
// debug-screenshots/window-focus.log y ver exactamente qué pasó (¿no
// encontró el proceso? ¿PowerShell está bloqueado por política de ejecución?
// ¿el hwnd salió en 0?) en vez de estar adivinando a ciegas.
//
// IMPORTANTE: el script se escribe a un archivo .ps1 temporal y se ejecuta
// con -File, en vez de pasarlo como texto en una sola línea con -Command
// "...". La primera versión de este código escapaba las comillas internas
// del script con backslash (\") para meterlo en -Command, pero esa forma de
// escapar es la de C/JS, no la que espera PowerShell al recibir el comando
// desde una shell de Windows — el resultado es que el script se ejecutaba
// "sin error" pero cortado o mal interpretado a medias, y por eso el log
// mostraba "OK" sin ningún resultado real debajo. Escribir el script a un
// archivo elimina ese problema por completo: no hace falta escapar nada.
function runPowerShellLogged(script, label) {
  if (process.platform !== 'win32') return;
  const logPath = path.join(DEBUG_DIR, 'window-focus.log');
  const tmpScriptPath = path.join(os.tmpdir(), `sp-winfocus-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
  const stamp = new Date().toISOString();
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
  } catch (_) { /* si no se puede crear la carpeta, se sigue igual, solo no habrá log */ }
  try {
    fs.writeFileSync(tmpScriptPath, script, 'utf8');
    const result = spawnSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpScriptPath],
      { windowsHide: true, timeout: 5000, encoding: 'utf8' }
    );
    const stdout = (result.stdout || '').trim();
    const stderr = (result.stderr || '').trim();
    const spawnErr = result.error ? `\nError al lanzar PowerShell: ${result.error.message}` : '';
    fs.appendFileSync(
      logPath,
      `[${stamp}] ${label}: código de salida ${result.status}${spawnErr}\n` +
      `STDOUT:\n${stdout || '(vacío)'}\n` +
      `STDERR:\n${stderr || '(vacío)'}\n\n`
    );
  } catch (err) {
    fs.appendFileSync(logPath, `[${stamp}] ${label}: EXCEPCIÓN\n${err.message}\n\n`);
  } finally {
    try { fs.unlinkSync(tmpScriptPath); } catch (_) { /* no pasa nada si no se pudo borrar */ }
  }
}

// Fuerza que la ventana de Chrome quede realmente al frente (con foco de
// verdad, no solo "visible detrás de todo") en Windows.
//
// Por qué hace falta esto: `page.bringToFront()` de Playwright usa el
// protocolo CDP (`Page.bringToFront`), que solo activa la PESTAÑA dentro del
// propio navegador. No obliga a Windows a poner esa ventana por encima de las
// demás que tengas abiertas. Windows tiene una protección llamada "foreground
// lock": por diseño, evita que un proceso que no sea el que tiene el foco en
// ese momento (como el proceso de Node que controla Playwright) le "robe" el
// foco a la ventana que tú estás usando. Por eso, aunque el código llame a
// bringToFront correctamente, Windows lo ignora en silencio y la ventana de
// Chrome se queda detrás.
//
// El truco para saltarse esa protección (usado también por otras apps de
// automatización) es simular una pulsación de la tecla Alt justo antes de
// pedir el foco: Windows permite el cambio de foco si el proceso que lo pide
// "acaba de generar" una entrada de teclado/mouse, así que un Alt simulado
// con keybd_event basta para cumplir esa condición sin afectar nada más en
// pantalla. Se usa PowerShell (ya viene con Windows) para llamar directamente
// a las funciones de user32.dll: no hace falta instalar nada extra.
function forceWindowFocusWindows() {
  if (process.platform !== 'win32') return; // Este truco es específico de Windows.
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SPWin32 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
${chromeWindowLocatorPs(PROFILE_DIR)}
Write-Output "hwnd=$hwnd"
if ($hwnd -ne [IntPtr]::Zero) {
  [SPWin32]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)      # Alt hacia abajo (engaña el bloqueo de foco de Windows)
  [SPWin32]::ShowWindow($hwnd, 9)                           # SW_RESTORE, por si estaba minimizada
  [SPWin32]::SetForegroundWindow($hwnd)
  [SPWin32]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)      # Alt hacia arriba
} else {
  Write-Output "No se encontró la ventana de Chrome de esta app (buscando por --user-data-dir)."
}
`;
  runPowerShellLogged(script, 'forceWindowFocusWindows');
}

// Fija (o suelta) la ventana de Chrome por encima de TODAS las demás
// ventanas del sistema, en Windows — el equivalente a "clavarla con una
// chincheta" para que se quede siempre visible, sin importar en qué otra
// ventana esté trabajando el usuario.
//
// Por qué esto es más confiable que forceWindowFocusWindows: aquella función
// usa SetForegroundWindow, que Windows puede negar (protección "foreground
// lock" contra procesos en segundo plano que intentan robar el foco). En
// cambio, SetWindowPos con HWND_TOPMOST NO pide el foco: solo cambia el
// ORDEN DE APILAMIENTO (z-order) de la ventana. Windows no restringe esto de
// la misma forma, así que funciona de manera mucho más consistente.
//
// OJO con combinarlo con la ventana maximizada ('normal'): una ventana
// maximizada Y fijada por encima de todo tapa la pantalla completa, incluido
// el propio panel. Por eso este fijado combina mejor con el modo "miniatura"
// (ventana pequeña en la esquina), pensado justo para poder ver ambas cosas
// a la vez.
function setWindowTopmostWindows(topmost = true) {
  if (process.platform !== 'win32') return;
  const insertAfter = topmost ? -1 : -2; // HWND_TOPMOST / HWND_NOTOPMOST
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SPWin32Pos {
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
}
"@
${chromeWindowLocatorPs(PROFILE_DIR)}
Write-Output "hwnd=$hwnd topmost=${topmost}"
if ($hwnd -ne [IntPtr]::Zero) {
  # SWP_NOMOVE (0x0002) | SWP_NOSIZE (0x0001) | SWP_NOACTIVATE (0x0010): solo
  # cambia el z-order, no mueve/redimensiona la ventana ni le pide el foco.
  $ok = [SPWin32Pos]::SetWindowPos($hwnd, [IntPtr]${insertAfter}, 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0010)
  Write-Output "SetWindowPos devolvió: $ok"
} else {
  Write-Output "No se encontró la ventana de Chrome de esta app (buscando por --user-data-dir)."
}
`;
  runPowerShellLogged(script, 'setWindowTopmostWindows');
}


// Copia texto al portapapeles del sistema en Windows (respaldo cuando
// navigator.clipboard falla dentro de la página de Facebook).
function setClipboardWindows(text) {
  if (process.platform !== 'win32') return false;
  try {
    const tmp = path.join(os.tmpdir(), `sp-clip-${Date.now()}.txt`);
    fs.writeFileSync(tmp, text, 'utf8');
    const safe = tmp.replace(/'/g, "''");
    const result = spawnSync(
      'powershell',
      [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `Get-Content -Raw -Encoding UTF8 '${safe}' | Set-Clipboard`
      ],
      { windowsHide: true, timeout: 5000, encoding: 'utf8' }
    );
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return result.status === 0;
  } catch (_) {
    return false;
  }
}

async function downloadToTemp(imageUrl) {
  let lastErr = null;
  console.log('📥 Descargando imagen para Facebook:', imageUrl);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1500 * attempt));
      const res = await fetch(imageUrl, {
        timeout: 60000,
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
        }
      });
      if (!res.ok) throw new Error(`No se pudo descargar la imagen (${res.status}) desde ${imageUrl}`);
      const buffer = await res.buffer();
      if (!buffer || buffer.length < 100) {
        throw new Error('La imagen descargada está vacía o incompleta');
      }
      let ext = '.jpg';
      try {
        ext = path.extname(new URL(imageUrl).pathname) || '.jpg';
      } catch (_) { /* usa .jpg por defecto si la URL no se puede parsear */ }
      if (!/^\.(jpe?g|png|gif|webp)$/i.test(ext)) ext = '.jpg';
      const tmpPath = path.join(os.tmpdir(), `sp-${Date.now()}-${attempt}${ext}`);
      fs.writeFileSync(tmpPath, buffer);
      console.log('✅ Imagen lista en', tmpPath, `(${buffer.length} bytes)`);
      return tmpPath;
    } catch (err) {
      lastErr = err;
      console.warn(`⚠️  Intento ${attempt + 1}/5 falló:`, err.message);
    }
  }
  throw lastErr;
}

async function resolveLocalImagePath(imageUrl) {
  if (!imageUrl || !String(imageUrl).trim()) {
    throw new Error('Esta publicación no tiene URL de imagen. Vuelve a subir la foto y guarda la publicación.');
  }
  let url = String(imageUrl).trim();

  // Rutas locales de la app: /uploads/... o uploads/...
  const uploadsMatch = url.match(/^(?:https?:\/\/[^/]+)?(\/uploads\/[\w.\-/%]+)$/i)
    || url.match(/^uploads\/([\w.\-/%]+)$/i);
  if (url.startsWith('/uploads/') || url.startsWith('uploads/')) {
    const rel = url.startsWith('/') ? url : '/' + url;
    const localPath = path.join(__dirname, '..', 'public', rel.replace(/^\/uploads/, 'uploads').replace(/^uploads/, 'uploads'));
    // public/uploads/...
    const candidates = [
      path.join(__dirname, '..', 'public', rel.replace(/^\//, '')),
      path.join(__dirname, '..', 'public', 'uploads', path.basename(rel)),
    ];
    for (const localPath of candidates) {
      if (fs.existsSync(localPath)) return localPath;
    }
    // Si no está en disco local, intentar bajarla si es URL absoluta
    if (/^https?:\/\//i.test(url)) {
      return downloadToTemp(url);
    }
    throw new Error(
      `No se encontró la imagen "${url}" en esta PC. ` +
      'Si la subiste solo en Railway, abre el panel en local, vuelve a subir la foto ' +
      'con "O sube una foto desde tu PC" y crea/guarda la publicación otra vez.'
    );
  }

  // URL local del panel (localhost) → convertir a archivo en disco si es /uploads/
  try {
    const u = new URL(url);
    if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && u.pathname.startsWith('/uploads/')) {
      const localPath = path.join(__dirname, '..', 'public', u.pathname.replace(/^\//, ''));
      if (fs.existsSync(localPath)) return localPath;
    }
  } catch (_) { /* no es URL absoluta */ }

  // Cualquier http(s): descargar a temporal
  if (/^https?:\/\//i.test(url)) {
    return downloadToTemp(url);
  }

  // Ruta de archivo absoluta en Windows/Linux
  if (fs.existsSync(url)) return url;

  throw new Error(
    `No se pudo usar la imagen "${url}". ` +
    'Vuelve a subirla desde el formulario (botón de archivo) y prepara de nuevo.'
  );
}

// --- Importar la sesión de Facebook desde el Chrome real del usuario ------
//
// Cuando el navegador automatizado inicia sesión "desde cero" (perfil vacío,
// sin historial), Facebook lo trata como un dispositivo nuevo y sospechoso, y
// a veces rechaza el login aunque los datos sean correctos. La forma de
// evitarlo es no volver a iniciar sesión nunca desde la automatización: en vez
// de eso, se copia la sesión ya iniciada y confiada del Chrome normal de esta
// misma PC hacia el perfil que usa Playwright.

function windowsChromeUserDataDir() {
  // Ruta estándar del Chrome de Windows para el usuario que está corriendo este programa.
  return path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'User Data');
}

// Devuelve la lista de perfiles de Chrome encontrados en esta PC (normalmente
// "Default" y, si el usuario tiene varias cuentas de Chrome, "Profile 1", "Profile 2", etc.),
// con su nombre visible para que el usuario elija cuál importar.
function listChromeProfiles() {
  const userDataDir = windowsChromeUserDataDir();
  if (!fs.existsSync(userDataDir)) {
    throw new Error(
      `No se encontró Google Chrome en esta PC (se buscó en "${userDataDir}"). ` +
      'Este import solo funciona si tienes Google Chrome instalado y ya usaste sesión ahí.'
    );
  }
  const entries = fs.readdirSync(userDataDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && (e.name === 'Default' || /^Profile \d+$/.test(e.name)));

  const profiles = entries.map(e => {
    let displayName = e.name;
    try {
      const prefsPath = path.join(userDataDir, e.name, 'Preferences');
      const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      if (prefs.profile && prefs.profile.name) displayName = prefs.profile.name;
    } catch (_) {
      // Si no se puede leer el nombre bonito, se usa el nombre de carpeta tal cual.
    }
    return { folder: e.name, name: displayName };
  });

  if (profiles.length === 0) {
    throw new Error('Se encontró la carpeta de Chrome, pero no ningún perfil dentro. Abre Chrome normalmente al menos una vez y vuelve a intentar.');
  }
  return profiles;
}

// Comprueba si queda algún proceso de Chrome corriendo en esta PC. Chrome
// puede seguir vivo en segundo plano (bandeja del sistema) aunque el usuario
// haya cerrado todas las ventanas visibles —por la opción "Seguir ejecutando
// apps en segundo plano" de chrome://settings/system—, y mientras eso pase, el
// archivo de cookies puede no tener los datos más recientes guardados en
// disco (se quedan solo en memoria o en el ".sqlite-wal" temporal), aunque la
// copia de archivos "funcione" sin lanzar ningún error de Node. Por eso no
// basta con capturar EBUSY/EPERM: hay que revisar activamente si el proceso
// sigue vivo antes de copiar.
function isChromeRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq chrome.exe" /FO CSV /NH', {
      encoding: 'utf8',
      windowsHide: true
    });
    return /chrome\.exe/i.test(out);
  } catch (_) {
    // Si no se pudo consultar (por ejemplo "tasklist" no disponible), se
    // asume que no está corriendo en vez de bloquear el flujo entero.
    return false;
  }
}

// Copia las cookies de sesión (donde vive el login de Facebook) desde el perfil
// real de Chrome elegido, hacia el perfil que usa la automatización.
// IMPORTANTE: hay que cerrar Google Chrome por completo antes de importar,
// porque mientras Chrome está abierto tiene ese archivo bloqueado para
// escritura exclusiva y la copia falla.
async function importChromeSession(profileFolder = 'Default') {
  // Se cierra primero la ventana automatizada (si había una abierta), porque
  // también bloquea su propio archivo de cookies mientras está corriendo.
  await closeContext();

  if (isChromeRunning()) {
    throw new Error(
      'Google Chrome sigue corriendo en esta PC (aunque hayas cerrado la ventana, puede ' +
      'seguir activo en segundo plano). Ábrelo, ve a los tres puntos → Configuración → ' +
      'Sistema, y desactiva "Seguir ejecutando apps en segundo plano al cerrar Google ' +
      'Chrome". Luego cierra Chrome del todo (comprueba que no quede su ícono en la bandeja ' +
      'del sistema, abajo a la derecha) y vuelve a intentar el import. Si sigue sin ' +
      'funcionar, abre el Administrador de tareas y verifica que no quede ningún ' +
      '"chrome.exe" en la lista de procesos.'
    );
  }

  const sourceUserDataDir = windowsChromeUserDataDir();
  const sourceDir = path.join(sourceUserDataDir, profileFolder);
  const sourceCookies = path.join(sourceDir, 'Network', 'Cookies');
  if (!fs.existsSync(sourceCookies)) {
    throw new Error(
      `No se encontró la sesión guardada en el perfil "${profileFolder}" de Chrome. ` +
      'Asegúrate de haber iniciado sesión en Facebook en ese Chrome al menos una vez.'
    );
  }

  // "Local State" vive en la raíz de "User Data" (no dentro de la carpeta del
  // perfil) y contiene la llave con la que Chrome desencripta las cookies. Sin
  // copiar también este archivo, las cookies copiadas quedan ilegibles y Chrome
  // simplemente actúa como si no hubiera sesión, pidiendo iniciar sesión de nuevo.
  const sourceLocalState = path.join(sourceUserDataDir, 'Local State');

  const destCookiesDir = path.join(PROFILE_DIR, 'Default', 'Network');
  const destCookies = path.join(destCookiesDir, 'Cookies');
  const destLocalState = path.join(PROFILE_DIR, 'Local State');
  fs.mkdirSync(destCookiesDir, { recursive: true });

  try {
    if (fs.existsSync(sourceLocalState)) {
      fs.copyFileSync(sourceLocalState, destLocalState);
    }
    // Se eliminan restos de journal/WAL viejos del destino: si quedan de una
    // sesión anterior, pueden dejar la base de cookies nueva en un estado
    // inconsistente al abrirla.
    for (const suffix of ['-journal', '-wal', '-shm']) {
      const stale = destCookies + suffix;
      if (fs.existsSync(stale)) fs.unlinkSync(stale);
    }
    fs.copyFileSync(sourceCookies, destCookies);
    // Si el Chrome de origen dejó datos recientes sin "checkpoint" en el
    // archivo principal (guardados solo en el WAL), esos archivos auxiliares
    // también deben copiarse; si no, la copia principal puede quedar sin las
    // cookies de sesión más recientes aunque el copiado no falle.
    for (const suffix of ['-wal', '-shm']) {
      const sourceSidecar = sourceCookies + suffix;
      if (fs.existsSync(sourceSidecar)) {
        fs.copyFileSync(sourceSidecar, destCookies + suffix);
      }
    }
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM') {
      throw new Error(
        'No se pudo leer la sesión porque Google Chrome está abierto ahorita mismo. ' +
        'Cierra TODAS las ventanas de Chrome (revisa que no quede ni un ícono en la ' +
        'bandeja/segundo plano) y vuelve a intentar el import.'
      );
    }
    throw err;
  }

  // --- Verificación real ---------------------------------------------------
  // Copiar los archivos sin errores NO garantiza que la sesión quedó
  // realmente utilizable (la copia puede quedar incompleta o Facebook puede
  // seguir sin reconocerla). En vez de asumir éxito, se abre Facebook con el
  // perfil recién importado y se comprueba de verdad si pide iniciar sesión,
  // para nunca reportar "importado bien" cuando en realidad no funcionó.
  const context = await getContext();
  const page = await getFreshPage(context);
  try {
    await gotoWithRetries(page, 'https://www.facebook.com/', { attempts: 2, baseTimeout: 20000 });
    await waitForBasicContent(page);
    const loginForm = page.locator('#email, input[name="email"]');
    const stillLoggedOut = (await loginForm.count()) > 0;
    if (stillLoggedOut) {
      throw new Error(
        'Los archivos se copiaron, pero Facebook sigue sin reconocer la sesión ' +
        '(pide iniciar sesión igual). Esto suele pasar si Chrome no estaba completamente ' +
        'cerrado al importar (revisa que no quede corriendo en segundo plano) o si la ' +
        'sesión en tu Chrome normal ya expiró: abre tu Chrome normal, entra a Facebook, ' +
        'confirma que estás logueado ahí, cierra Chrome del todo y vuelve a importar.'
      );
    }
  } finally {
    await page.close().catch(() => {});
  }

  return { imported: true };
}

// Cierra la ventana automatizada actual, si hay una abierta. Se usa antes de
// importar una sesión nueva, para que el archivo de cookies quede libre.
async function closeContext() {
  if (contextPromise) {
    try {
      const ctx = await contextPromise;
      await ctx.close();
    } catch (_) {
      // Si ya estaba cerrada o algo falló al cerrarla, no es grave: se descarta igual.
    }
    contextPromise = null;
  }
}

async function saveDebugScreenshot(page, label) {
  try {
    if (!fs.existsSync(DEBUG_DIR)) fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const file = path.join(DEBUG_DIR, `${label}-${Date.now()}.png`);
    await page.screenshot({ path: file }).catch(() => {});
    return file;
  } catch (_) {
    return null;
  }
}

// Cuando algo falla dentro del cuadro de publicación (no se encuentra el
// textbox, no se encuentra el botón de foto, etc.), en vez de seguir
// adivinando selectores a ciegas, se guarda una captura Y un archivo con la
// estructura real que Facebook mostró en ese momento (qué botones había, con
// qué aria-label, qué cuadros editables, etc.). Esto permite ajustar el
// código con datos reales de la cuenta/grupo del usuario en la próxima vuelta,
// en vez de probar variaciones de selectores sin saber qué es lo que realmente
// está fallando.
async function dumpComposerDebugInfo(page, hasDialog, label) {
  const screenshot = await saveDebugScreenshot(page, label);
  let infoPath = null;
  try {
    const info = await page.evaluate(() => {
      const rectOf = (el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      };
      const describeEditable = (el) => ({
        tag: el.tagName,
        role: el.getAttribute('role'),
        ariaLabel: el.getAttribute('aria-label'),
        textSample: (el.innerText || '').slice(0, 60),
        rect: rectOf(el)
      });
      const describeButton = (el) => ({
        tag: el.tagName,
        role: el.getAttribute('role'),
        ariaLabel: el.getAttribute('aria-label'),
        textSample: (el.innerText || '').slice(0, 40),
        rect: rectOf(el)
      });
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
      // Se reporta CADA diálogo por separado (en vez de asumir cuál es el
      // correcto), para poder ver de un vistazo cuál de ellos tiene de verdad
      // el editor con el cuadro de texto y los botones.
      const dialogsInfo = dialogs.map((d, i) => ({
        index: i,
        ariaLabel: d.getAttribute('aria-label'),
        editableBoxes: Array.from(d.querySelectorAll('[role="textbox"], [contenteditable="true"]')).map(describeEditable),
        buttons: Array.from(d.querySelectorAll('[role="button"], button, [aria-label]'))
          .map(describeButton)
          .filter(b => b.ariaLabel || b.role === 'button')
          .slice(0, 60),
        fileInputCount: d.querySelectorAll('input[type="file"]').length
      }));
      return {
        url: window.location.href,
        dialogCount: dialogs.length,
        dialogs: dialogsInfo,
        // También se guarda lo que hay FUERA de cualquier diálogo, por si el
        // composer es inline (sin modal) en este diseño de grupo.
        pageLevel: {
          editableBoxes: Array.from(document.querySelectorAll('[role="textbox"], [contenteditable="true"]'))
            .filter(el => !el.closest('[role="dialog"]'))
            .map(describeEditable),
          fileInputCount: Array.from(document.querySelectorAll('input[type="file"]'))
            .filter(el => !el.closest('[role="dialog"]')).length
        }
      };
    });
    if (!fs.existsSync(DEBUG_DIR)) fs.mkdirSync(DEBUG_DIR, { recursive: true });
    infoPath = path.join(DEBUG_DIR, `${label}-${Date.now()}.json`);
    fs.writeFileSync(infoPath, JSON.stringify(info, null, 2));
  } catch (_) {
    // Si ni siquiera se puede inspeccionar el DOM, se sigue sin el archivo de diagnóstico.
  }
  return { screenshot, infoPath };
}

// Navega a `url` reintentando con tiempos de espera cada vez más largos. Se usa
// waitUntil: 'commit' (en cuanto el navegador recibe respuesta y empieza a
// pintar la página) en lugar de 'domcontentloaded' o 'load', porque con
// conexiones lentas o inestables (redes internacionales, restricciones de país,
// etc.) esperar la carga completa puede tardar mucho más de lo razonable, y aquí
// solo necesitamos que la página empiece a existir para poder interactuar con
// ella.
async function gotoWithRetries(page, url, { attempts = 3, baseTimeout = 25000 } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    const timeout = baseTimeout + i * 20000; // 25s, 45s, 65s
    try {
      await page.goto(url, { waitUntil: 'commit', timeout });
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

async function waitForBasicContent(page, timeout = 30000) {
  try {
    await page.waitForLoadState('domcontentloaded', { timeout });
  } catch (_) {
    // Se ignora: seguimos adelante con lo que haya cargado hasta ahora.
  }
}

// --- Localización robusta del cuadro de texto -----------------------------
//
// En vez de depender de selectores concretos (role="textbox", clases de
// Facebook, textos de marcador de posición) que Facebook cambia con cada
// rediseño, esta función calcula DIRECTAMENTE en la página cuál es el
// elemento editable visible más grande dentro del diálogo (o de toda la
// página si no hay diálogo), y hace clic ahí con coordenadas reales de mouse.
// Esto es mucho más resistente a cambios de Facebook que buscar un selector
// exacto, y también evita fallos por elementos superpuestos que a veces
// bloquean los clics "normales" de Playwright.
async function findComposerRect(page, restrictToDialog, { excludeFeedItems = false } = {}) {
  return page.evaluate(({ restrictToDialog, excludeFeedItems }) => {
    let candidates;
    if (restrictToDialog) {
      // IMPORTANTE: Facebook a veces deja abierto más de un [role="dialog"] a
      // la vez (por ejemplo, un diálogo "cascarón" casi vacío junto al que de
      // verdad contiene el editor con el cuadro de texto). Asumir que el
      // ÚLTIMO es siempre el correcto falla en esos casos. Por eso se buscan
      // cuadros editables dentro de CUALQUIERA de los diálogos abiertos, no
      // solo el último, y se toma el más grande de todos ellos.
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
      candidates = dialogs.flatMap(d => Array.from(d.querySelectorAll('[role="textbox"], [contenteditable="true"]')));
    } else {
      candidates = Array.from(document.querySelectorAll('[role="textbox"], [contenteditable="true"]'));
    }
    let best = null;
    let bestArea = 0;
    for (const el of candidates) {
      // Descarta cuadros que estén dentro de una publicación del feed (esos
      // son casi siempre cajas de comentarios de OTRAS publicaciones, no el
      // cuadro para crear una publicación nueva).
      if (excludeFeedItems && el.closest('[role="article"], article')) continue;
      const r = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const visible =
        r.width > 30 && r.height > 15 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        r.top < window.innerHeight && r.bottom > 0 &&
        r.left < window.innerWidth && r.right > 0;
      const area = r.width * r.height;
      if (visible && area > bestArea) {
        bestArea = area;
        best = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
    }
    return best;
  }, { restrictToDialog, excludeFeedItems });
}

// Sondea repetidamente (el modal puede tardar en terminar de renderizarse)
// hasta encontrar el cuadro editable, o agotar el tiempo dado.
//
// Usa dos estrategias combinadas, porque ninguna es 100% fiable por sí sola:
// 1) Calcular el elemento editable más grande y hacer clic ahí por coordenadas
//    (funciona bien en la mayoría de los casos, pero puede fallar si Windows
//    tiene escalado de pantalla activado —125%, 150%, etc.—, lo que desajusta
//    las coordenadas calculadas).
// 2) Como respaldo, hacer clic directamente sobre el texto del marcador de
//    posición visible ("Crea una publicación...", "¿Qué estás pensando...",
//    etc.) usando el propio sistema de clics de Playwright, que no depende de
//    coordenadas manuales y funciona igual sin importar el escalado de pantalla.
// Comprueba si el cuadro de publicación ya tiene texto adentro. Se usa
// después de intentar pegar/escribir, para confirmar de verdad que quedó
// ahí (en vez de asumirlo solo porque no hubo ningún error de Playwright).
async function composerHasText(page, restrictToDialog) {
  try {
    return await page.evaluate((restrict) => {
      let boxes;
      if (restrict) {
        // Igual que en findComposerRect: no asumir que el último diálogo es
        // el correcto, revisar todos los que estén abiertos.
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
        boxes = dialogs.flatMap(d => Array.from(d.querySelectorAll('[role="textbox"], [contenteditable="true"]')));
      } else {
        boxes = Array.from(document.querySelectorAll('[role="textbox"], [contenteditable="true"]'));
      }
      for (const b of boxes) {
        if (b.innerText && b.innerText.trim().length > 0) return true;
      }
      return false;
    }, restrictToDialog);
  } catch (_) {
    return false;
  }
}

// Devuelve el texto que hay actualmente en el/los cuadro(s) editable(s), en
// vez de solo un true/false como composerHasText. Se usa para comparar
// "antes" y "después" de un intento de pegado y así confirmar de verdad si
// algo nuevo quedó escrito (en vez de asumir éxito solo porque Playwright no
// lanzó ningún error, que es justo lo que fallaba antes con el enlace).
async function getComposerText(page, restrictToDialog) {
  try {
    return await page.evaluate((restrict) => {
      let boxes;
      if (restrict) {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
        boxes = dialogs.flatMap(d => Array.from(d.querySelectorAll('[role="textbox"], [contenteditable="true"]')));
      } else {
        boxes = Array.from(document.querySelectorAll('[role="textbox"], [contenteditable="true"]'));
      }
      return boxes.map(b => b.innerText || '').join('\n');
    }, restrictToDialog);
  } catch (_) {
    return '';
  }
}

// Espera, DENTRO de la misma ventana ya preparada, a que el usuario le dé clic
// a "Publicar" dentro de Facebook. La app nunca hace ese clic — solo lo
// detecta para poder avanzar sola al siguiente grupo.
//
// Cómo se detecta: cuando Facebook termina de publicar, cierra el cuadro de
// publicación (el modal desaparece, o si era el cuadro fijo de arriba del
// grupo, el texto se borra solo). Eso es lo que se vigila aquí.
//
// Esto es una detección por comportamiento, no una confirmación oficial de
// Facebook: si el usuario cierra el cuadro sin publicar (por ejemplo, le da
// a "Cancelar" o cierra la pestaña), esta función igual lo interpretaría
// como "publicado". Por eso se exige que el cuadro haya estado abierto un
// mínimo de tiempo antes de considerarlo válido, para filtrar cierres
// accidentales/inmediatos.
// Guarda, en un log aparte, las peticiones POST "candidatas" que Facebook manda
// mientras el cuadro de publicación está abierto. Sirve para calibrar el
// detector: si algún día la detección automática deja de funcionar (Facebook
// cambia el nombre interno de su operación), revisando este archivo se puede
// ver el nombre real que hay que buscar, en vez de adivinar a ciegas.
function logCandidatePostRequest(url, opName, matched) {
  try {
    if (!fs.existsSync(DEBUG_DIR)) fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const line = `${new Date().toISOString()} | ${matched ? 'COINCIDE' : 'descartada'} | ${opName || '(sin nombre)'} | ${url}\n`;
    fs.appendFile(path.join(DEBUG_DIR, 'publish-detection.log'), line, () => {});
  } catch (_) { /* el log es solo para diagnóstico: si falla, no debe romper nada */ }
}

// Espera, DENTRO de la misma ventana ya preparada, a que el usuario le dé
// clic a "Publicar" dentro de Facebook. La app nunca hace ese clic — solo lo
// detecta para poder avanzar sola al siguiente grupo. Usa dos señales:
//
// 1) SEÑAL PRINCIPAL (la más confiable): la propia petición de red que
//    Facebook manda a su API interna al crear la publicación. Se identifica
//    por el nombre de la operación (fb_api_req_friendly_name), que para
//    crear una publicación siempre incluye la palabra "Create" junto con
//    "Story", "Post" o "Composer" (el nombre exacto varía según el tipo de
//    grupo, por eso se busca así de flexible en vez de un nombre fijo).
// 2) SEÑAL DE RESPALDO: si por algún motivo no se detecta esa petición
//    (por ejemplo, Facebook cambió el nombre interno), se vigila igual que
//    antes si el cuadro de publicación se cierra solo.
//
// Todo POST candidato que pase por la ventana se apunta en
// debug-screenshots/publish-detection.log, así que si esto deja de
// funcionar en algún momento, ese archivo dice exactamente qué nombre de
// operación usó Facebook esa vez, para poder ajustar el patrón con datos
// reales en vez de a ciegas.
async function waitForPostSubmitted(page, hasDialog, { timeoutMs = 30 * 60 * 1000 } = {}) {
  // IMPORTANTE: cerrar el diálogo NO significa "Publicar".
  // "Cancelar" también cierra el diálogo; si solo miramos eso, la cadena
  // automática prepara el siguiente grupo aunque el usuario haya cancelado.
  // Solo contamos como publicado cuando Facebook manda la petición de crear
  // la publicación (graphql/ajax con nombre Create+Story/Post/Composer).
  const minOpenMs = 1200;
  await page.waitForTimeout(minOpenMs).catch(() => {});

  let requestListener = null;
  let resolved = false;

  const cleanup = () => {
    if (requestListener) {
      try { page.off('request', requestListener); } catch (_) {}
      requestListener = null;
    }
  };

  try {
    const published = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!resolved) { resolved = true; resolve(false); }
      }, timeoutMs);

      requestListener = (req) => {
        try {
          if (req.method() !== 'POST') return;
          if (!/\/api\/graphql\/|\/ajax\//.test(req.url())) return;
          const body = req.postData() || '';
          const match = body.match(/fb_api_req_friendly_name=([^&]+)/);
          const opName = match ? decodeURIComponent(match[1]) : '';
          // Facebook cambia estos nombres con frecuencia; se amplía la detección.
          const looksLikePublish =
            (/create/i.test(opName) && /(story|post|composer|feed|status)/i.test(opName))
            || /ComposerStory|StoryCreate|PostCreate|ComposerPublish|PublishPost|ComposerPost|FeedComposer|Checkin|GroupComposer/i.test(opName)
            || (/composer/i.test(body) && /publish|create_story|create_post|story_create/i.test(body) && /fb_api_req_friendly_name/i.test(body));
          try { if (opName) logCandidatePostRequest(req.url(), opName, looksLikePublish); } catch (_) {}
          if (looksLikePublish && !resolved) {
            console.log('📣 Facebook: se detectó publicación →', opName || '(por cuerpo de petición)');
            resolved = true;
            clearTimeout(timer);
            resolve(true);
          }
        } catch (_) { /* ignore */ }
      };
      page.on('request', requestListener);

      // Si el usuario cierra la pestaña, se corta la cadena (no es publicar).
      page.waitForEvent('close', { timeout: timeoutMs }).then(() => {
        if (!resolved) { resolved = true; clearTimeout(timer); resolve(false); }
      }).catch(() => {});
    });

    return published;
  } finally {
    cleanup();
  }
}


async function focusComposer(page, restrictToDialog, timeoutMs = 20000, triggerPattern = null) {
  const deadline = Date.now() + timeoutMs;
  // No usar .last(): igual que en findComposerRect, el diálogo correcto no
  // siempre es el último cuando Facebook abre más de uno a la vez.
  const scope = restrictToDialog ? page.getByRole('dialog') : page;
  while (Date.now() < deadline) {
    const rect = await findComposerRect(page, restrictToDialog).catch(() => null);
    if (rect) {
      await page.mouse.click(rect.x, rect.y);
      return true;
    }
    if (triggerPattern) {
      try {
        const placeholder = scope.getByText(triggerPattern).first();
        if (await placeholder.count() > 0) {
          await placeholder.click({ timeout: 3000 });
          return true;
        }
      } catch (_) {
        // Sigue intentando con el sondeo normal.
      }
    }
    await page.waitForTimeout(400);
  }
  return false;
}

/**
 * Abre (o reutiliza) una ventana de Chrome con la sesión guardada del usuario,
 * va al grupo indicado, escribe el texto y adjunta la imagen si hay una.
 *
 * IMPORTANTE: esta función nunca hace clic en "Publicar". Deja todo listo en el
 * cuadro de publicación para que el usuario lo revise y publique él mismo desde
 * el navegador — el paso final de confirmación siempre es manual.
 *
 * Cada paso reporta un `status` distinto para que el panel pueda mostrar un
 * mensaje específico según lo que haya fallado, en vez de un error genérico.
 */
// Hace todo el trabajo de preparar la publicación (navegar al grupo, abrir
// el cuadro, pegar/escribir texto, adjuntar imagen) sobre una pestaña
// (`page`) que YA existe. Se separó de prepareGroupPost para poder
// reutilizar la misma pestaña al encadenar grupos automáticamente (ver
// autoAdvanceChain en routes/posts.js), en vez de abrir una pestaña nueva
// cada vez — eso es lo que hace que el encadenado automático sea tan rápido
// como el manual, que siempre reutilizó la misma ventana.
async function fillGroupPost(page, opts) {
  return withPrepareLock(() => fillGroupPostUnlocked(page, opts));
}


/** Orden fijo del texto que se pega en Facebook: precio → teléfono → enlace(s) → descripción. */
function orderFacebookCaption(caption, linkUrl) {
  let price = '';
  let phone = '';
  const links = [];
  let raw = caption != null ? String(caption).trim() : '';
  if (linkUrl) {
    const u = String(linkUrl).trim();
    if (u) links.push(u);
  }

  const priceMatch = raw.match(/(?:💰\s*)?Precio:\s*([^\n]+)/i);
  if (priceMatch) {
    price = priceMatch[1].trim();
    raw = raw.replace(/(?:^|\n)\s*(?:💰\s*)?Precio:\s*[^\n]*/gi, '\n');
  }

  const phoneMatch = raw.match(/📞\s*([^\n]+)/);
  if (phoneMatch) {
    phone = phoneMatch[1].trim();
  }
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    raw = raw.split('\n').filter((line) => {
      if (/📞/.test(line)) return false;
      const d = line.replace(/\D/g, '');
      if (digits && d && d === digits) return false;
      return true;
    }).join('\n');
  }

  raw = raw.split('\n').filter((line) => {
    const t = line.trim();
    const m = t.match(/https?:\/\/\S+/i);
    if (m && /^https?:\/\/\S+$/i.test(t)) {
      if (!links.includes(m[0])) links.push(m[0]);
      return false;
    }
    // línea que es solo URL
    if (/^https?:\/\/\S+/i.test(t)) {
      const only = t.match(/https?:\/\/\S+/i)[0];
      if (!links.includes(only)) links.push(only);
      return false;
    }
    return true;
  }).join('\n');

  const desc = raw.replace(/\n{3,}/g, '\n\n').trim();
  const parts = [];
  if (price) parts.push('Precio: ' + price);
  if (phone) parts.push('📞 ' + phone);
  links.forEach((u) => parts.push(u));
  if (desc) parts.push(desc);
  return parts.join('\n\n');
}

async function fillGroupPostUnlocked(page, { groupUrl, caption, linkUrl, imageUrl, windowMode = 'normal', pinTopmost = false }) {
  // Reordenar SIEMPRE antes de pegar en Facebook (por si llega desordenado).
  caption = orderFacebookCaption(caption, linkUrl);
  linkUrl = '';

  if (!groupUrl) throw new Error('Falta la URL del grupo');

  await page.bringToFront().catch(() => {});
  // bringToFront() por sí solo no basta en Windows (ver forceWindowFocusWindows
  // más arriba): se refuerza con el truco a nivel de sistema operativo.
  forceWindowFocusWindows();

  // --- Paso 1: navegar al grupo ---
  try {
    await gotoWithRetries(page, groupUrl);
  } catch (err) {
    return {
      status: 'navigation_timeout',
      message: 'Se abrió el navegador pero Facebook tardó demasiado en responder ' +
        '(posible conexión lenta o inestable). La ventana sigue abierta: espera a que ' +
        'termine de cargar y luego escribe/pega el texto tú mismo (ya lo tienes copiado ' +
        'con el botón "Copiar texto" del panel). Si vuelve a pasar, intenta de nuevo ' +
        'con el botón "Preparar en navegador" cuando la conexión mejore.'
    };
  }

  await waitForBasicContent(page);

  // Si Facebook pide login, se detiene aquí: el usuario inicia sesión a mano en
  // esa misma ventana (solo hace falta la primera vez, luego queda guardada).
  try {
    const loginForm = page.locator('#email, input[name="email"]');
    if (await loginForm.count() > 0) {
      if (IS_SERVER_MODE) {
        // En el servidor (Railway) no hay ventana visible: se cierra esta pestaña
        // y el panel abre el login remoto (captura en vivo + clics/teclado).
        try { await page.close(); } catch (_) {}
        return {
          status: 'login_required',
          mode: 'server',
          message: 'Facebook pide iniciar sesión. Se abrirá la ventana de inicio de sesión dentro del panel; ' +
            'inicia sesión ahí y luego vuelve a pulsar «Preparar en navegador».'
        };
      }
      return {
        status: 'login_required',
        mode: 'local',
        message: 'Inicia sesión en la ventana del navegador que se abrió y luego intenta de nuevo desde el panel.'
      };
    }
  } catch (_) {
    // Si ni siquiera se puede consultar el DOM todavía, se sigue adelante.
  }

  // --- Paso 2: abrir/localizar el cuadro "Crear publicación" del grupo ---
  //
  // IMPORTANTE: se intenta PRIMERO hacer clic en el texto disparador ("Escribe
  // algo...", "¿Qué estás pensando...", etc.) para abrir el modal real de
  // publicación. Esto es lo más seguro, porque busca ESE elemento específico.
  //
  // Antes se había probado invertir el orden (buscar primero, a ciegas, el
  // cuadro editable más grande de toda la página) para cubrir los grupos que
  // muestran el cuadro ya visible sin modal — pero eso resultó peligroso: en
  // una página de grupo con el feed cargado, el cuadro de comentarios de
  // alguna publicación ajena puede ser igual de grande (o más) que el propio
  // disparador, y el texto terminaba escribiéndose en un comentario ajeno en
  // vez de en una publicación nueva, sin ningún aviso de error (porque
  // "escribir" sí funcionaba, solo que en el lugar equivocado). Por eso ese
  // método solo se usa ahora como ÚLTIMO recurso, y excluyendo cualquier
  // cuadro que esté dentro de una publicación del feed (comentarios).
  const triggerPattern = /¿Qué estás pensando|Escribe algo|Crea una publicación|Publica algo|Escríbele algo|Write something|What's on your mind|Create a public post|Say something|Post something/i;

  let dialogOpened = false;
  let hasDialog = false;

  const composerTrigger = page.getByText(triggerPattern).first();
  try {
    await composerTrigger.waitFor({ state: 'visible', timeout: 40000 });
    await composerTrigger.click({ timeout: 10000 });
    dialogOpened = true;
  } catch (err) {
    dialogOpened = false;
  }

  if (dialogOpened) {
    try {
      // No depender de CUÁL diálogo en particular esté visible (con .last()):
      // solo confirmar que apareció al menos uno, sea cual sea.
      await page.waitForFunction(
        () => document.querySelectorAll('[role="dialog"]').length > 0,
        { timeout: 8000 }
      );
      hasDialog = true;
    } catch (_) {
      hasDialog = false;
    }
  }

  // Respaldo: solo si NO se encontró ningún texto disparador. Excluye
  // cualquier cuadro editable que esté dentro de una publicación del feed
  // (comentarios de otros posts), para no escribir en el lugar equivocado.
  if (!dialogOpened) {
    const inlineRect = await findComposerRect(page, false, { excludeFeedItems: true }).catch(() => null);
    if (inlineRect) {
      await page.mouse.click(inlineRect.x, inlineRect.y);
      dialogOpened = true;
      await page.waitForTimeout(500);
      try {
        await page.waitForFunction(
          () => document.querySelectorAll('[role="dialog"]').length > 0,
          { timeout: 3000 }
        );
        hasDialog = true;
      } catch (_) {
        hasDialog = false;
      }
    }
  }

  if (!dialogOpened) {
    const shot = await saveDebugScreenshot(page, 'trigger-not-found');

    // Antes de asumir un simple "no lo encontré", se revisa si Facebook está
    // mostrando un motivo concreto por el que no hay cuadro de publicación
    // (sin permiso para publicar, solicitud de ingreso pendiente, etc.), para
    // dar un mensaje útil en vez de uno genérico cuando aplica.
    const blockedPattern = /Solo los administradores pueden publicar|Debes unirte al grupo|solicitud está pendiente|no tienes permiso para publicar|Only admins can post|You must join the group|request to join|pending approval/i;
    let blockedReason = null;
    try {
      const blockedEl = page.getByText(blockedPattern).first();
      if (await blockedEl.count() > 0) {
        blockedReason = (await blockedEl.innerText().catch(() => null));
      }
    } catch (_) { /* si no se puede consultar, se sigue con el mensaje genérico */ }

    return {
      status: 'composer_not_found',
      message: blockedReason
        ? `Facebook muestra este aviso en el grupo: "${blockedReason.trim()}". Puede que no tengas ` +
          'permiso para publicar ahí todavía (por ejemplo, si tu solicitud de ingreso sigue pendiente ' +
          'o el grupo solo deja publicar a administradores). Revisa la ventana del navegador.'
        : 'La página del grupo cargó, pero no se encontró el cuadro de publicación ' +
          'automáticamente (puede que la página siga cargando, que el grupo tenga un diseño ' +
          'distinto, o que no tengas permiso para publicar ahí). Ábrelo manualmente en la ' +
          'ventana que se abrió y escribe/pega el texto (ya lo tienes copiado con el botón ' +
          '"Copiar texto" del panel).' +
          (shot ? ` (Se guardó una captura para revisar: ${shot})` : '')
    };
  }

  // Da tiempo a que el modal (si se abrió uno) termine de animarse/renderizarse
  // antes de buscar el cuadro de texto.
  await page.waitForTimeout(800);

  // --- Paso 3: adjuntar IMAGEN primero ---
  // Orden: foto → texto. Si el enlace va antes, Facebook a veces bloquea la foto.
  let imageWarning = null;
  let imageDebug = null;

  if (imageUrl) {
    let localPath = null;
    try {
      localPath = await resolveLocalImagePath(imageUrl);
      console.log('📎 Adjuntando imagen desde', localPath);
    } catch (err) {
      imageWarning = `No se pudo obtener la imagen (${err.message}). ` +
        'Adjúntala manualmente con el botón "Foto/video" de Facebook.';
      console.warn('⚠️', imageWarning);
    }

    if (localPath) {
      let attached = false;
      await page.waitForTimeout(600);

      async function tryFileChooser(clickable) {
        try {
          const [fileChooser] = await Promise.all([
            page.waitForEvent('filechooser', { timeout: 8000 }),
            clickable.click({ timeout: 5000, force: true })
          ]);
          await fileChooser.setFiles(localPath);
          return true;
        } catch (_) {
          return false;
        }
      }

      async function tryAllFileInputs(root) {
        const loc = root.locator('input[type="file"]');
        const n = await loc.count();
        for (let i = 0; i < n; i++) {
          try {
            const input = loc.nth(i);
            // Algunos inputs solo aceptan video; preferir image si hay accept
            const accept = (await input.getAttribute('accept').catch(() => '')) || '';
            if (accept && /video/i.test(accept) && !/image/i.test(accept)) continue;
            await input.setInputFiles(localPath);
            return true;
          } catch (_) {}
        }
        return false;
      }

      // 1) Clic en botones típicos de Foto/video (dispara filechooser)
      const photoBtnSelectors = [
        '[aria-label*="Foto/video" i]',
        '[aria-label*="Foto / video" i]',
        '[aria-label*="Photo/video" i]',
        '[aria-label*="Photo / video" i]',
        '[aria-label*="Agregar foto" i]',
        '[aria-label*="Añadir foto" i]',
        '[aria-label*="Add photo" i]',
        '[aria-label*="Foto" i]',
        '[aria-label*="Photo" i]',
        'div[role="button"][aria-label*="oto" i]',
        'div[role="button"][aria-label*="Photo" i]'
      ];
      for (const sel of photoBtnSelectors) {
        if (attached) break;
        const roots = hasDialog
          ? [page.getByRole('dialog'), page]
          : [page];
        for (const root of roots) {
          if (attached) break;
          const btn = root.locator(sel).first();
          if (await btn.count() === 0) continue;
          attached = await tryFileChooser(btn);
        }
      }

      // 2) Por texto visible
      if (!attached) {
        const byText = page.getByText(/Foto\s*\/\s*video|Foto o video|Photo\s*\/\s*video|Add photo|Agregar foto|Añadir foto/i).first();
        if (await byText.count() > 0) {
          attached = await tryFileChooser(byText);
        }
      }

      // 3) Inputs file ocultos (en diálogo y en toda la página)
      if (!attached) {
        if (hasDialog) {
          attached = await tryAllFileInputs(page.getByRole('dialog'));
        }
        if (!attached) {
          attached = await tryAllFileInputs(page);
        }
      }

      // 4) Reintento corto
      if (!attached) {
        await page.waitForTimeout(1500);
        try { await focusComposer(page, hasDialog, 4000, triggerPattern); } catch (_) {}
        attached = await tryAllFileInputs(page);
      }

      if (attached) {
        console.log('✅ setInputFiles/filechooser OK — esperando miniatura…');
        let thumbnailShown = false;
        for (let i = 0; i < 12 && !thumbnailShown; i++) {
          await page.waitForTimeout(500);
          const blob = await page.locator('img[src^="blob:"]').count();
          const fbcdn = await page.locator('img[src*="scontent"], img[src*="fbcdn"]').count();
          thumbnailShown = blob > 0 || fbcdn > 1;
        }
        if (!thumbnailShown) {
          // Facebook a veces no muestra blob: de inmediato; no marcar error si el input aceptó el archivo
          console.log('ℹ️  No se vio miniatura blob, pero el archivo se envió al input.');
        }
      } else {
        imageWarning = 'No se pudo adjuntar la foto automáticamente en Facebook. ' +
          'En la ventana del grupo, usa el botón "Foto/video", elige la imagen, y pega el texto (Ctrl+V) si hace falta.';
        try {
          imageDebug = await dumpComposerDebugInfo(page, hasDialog, 'foto-no-encontrada');
        } catch (_) {}
        console.warn('⚠️', imageWarning);
      }
    }
  }

  // Tras la foto, el diálogo puede haberse re-renderizado: volver a enfocar.
  await page.waitForTimeout(1000);
  try { await focusComposer(page, hasDialog, 6000, triggerPattern); } catch (_) {}

  // --- Paso 4: texto + teléfono (pegar) -------
  //
  // Facebook cambia el diseño del cuadro de publicación con frecuencia, así que
  // adivinar por coordenadas o por selector dónde hacer clic para escribir es
  // frágil (puede fallar por escalado de pantalla, idioma, tipo de grupo, etc.).
  // En vez de depender SOLO de eso, primero se copia el texto al portapapeles
  // de la propia ventana automatizada — esto casi nunca falla — para que, pase
  // lo que pase con el intento automático de escribir, el usuario siempre
  // tenga un Ctrl+V listo y funcionando como respaldo garantizado. El intento
  // de escribir solo automáticamente queda como un "bonus": si funciona, mejor
  // (ya queda listo sin que el usuario haga nada); si no, no es grave.
  let clipboardReady = false;
  if (caption) {
    for (let attempt = 0; attempt < 3 && !clipboardReady; attempt++) {
      try {
        if (attempt > 0) await page.waitForTimeout(400);
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://www.facebook.com' });
        await page.evaluate(async (text) => {
          try {
            await navigator.clipboard.writeText(text);
          } catch (_) {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.left = '-9999px';
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            document.execCommand('copy');
            ta.remove();
          }
        }, caption);
        clipboardReady = true;
      } catch (_) {
        // Siguiente intento / respaldo de Windows abajo.
      }
    }
    // Respaldo: portapapeles real de Windows (Ctrl+V funciona aunque falle la API web).
    if (!clipboardReady && setClipboardWindows(caption)) {
      clipboardReady = true;
    }
  }

  let autoTyped = false;
  let textDebug = null;
  if (caption) {
    // Tiempo más corto que antes (era de 20s): ahora es solo un intento extra,
    // no el único camino, así que no vale la pena hacer esperar tanto al usuario.
    const composerFound = await focusComposer(page, hasDialog, 8000, triggerPattern);
    if (composerFound) {
      // Asegurar foco real en un contenteditable del diálogo (tras adjuntar foto).
      try {
        await page.evaluate((restrict) => {
          const roots = restrict
            ? Array.from(document.querySelectorAll('[role="dialog"]'))
            : [document.body];
          for (const root of roots) {
            const boxes = root.querySelectorAll('[role="textbox"], [contenteditable="true"]');
            for (const b of boxes) {
              const r = b.getBoundingClientRect();
              if (r.width > 80 && r.height > 20) {
                b.focus();
                b.click();
                return true;
              }
            }
          }
          return false;
        }, hasDialog);
        await page.waitForTimeout(200);
      } catch (_) {}
      // Método preferido: pegar con Ctrl+V el texto que ya quedó copiado al
      // portapapeles en el paso anterior.
      if (clipboardReady) {
        try {
          await page.keyboard.press('Control+V');
          await page.waitForTimeout(700);
          autoTyped = await composerHasText(page, hasDialog);
        } catch (_) {
          autoTyped = false;
        }
      }
      // Respaldo: si el pegado no se pudo confirmar, se intenta escribir el
      // texto letra por letra como antes.
      if (!autoTyped) {
        try {
          await page.keyboard.type(caption, { delay: 10 });
          await page.waitForTimeout(300);
          autoTyped = await composerHasText(page, hasDialog);
        } catch (_) {
          // No pasa nada: sigue disponible el texto copiado al portapapeles.
        }
      }
    }
    // Si después de todo esto el texto no quedó puesto, se guarda diagnóstico
    // real (captura + estructura del DOM) en vez de seguir adivinando a ciegas.
    if (!autoTyped) {
      textDebug = await dumpComposerDebugInfo(page, hasDialog, 'texto-no-pegado');
    }
  }

  // --- Paso 5: enlace SOLO al final (pegar) -----------
  // Facebook reconoce mejor la URL si llega con Ctrl+V sola, no letra a letra.
  // En Windows el portapapeles del sistema (Set-Clipboard) es más fiable que
  // navigator.clipboard dentro de la página.
  let linkTyped = false;
  if (linkUrl) {
    await page.waitForTimeout(400);
    const composerFound = await focusComposer(page, hasDialog, 8000, triggerPattern);
    if (composerFound) {
      // Foco explícito al contenteditable
      try {
        await page.evaluate((restrict) => {
          const roots = restrict
            ? Array.from(document.querySelectorAll('[role="dialog"]'))
            : [document.body];
          for (const root of roots) {
            for (const b of root.querySelectorAll('[role="textbox"], [contenteditable="true"]')) {
              const r = b.getBoundingClientRect();
              if (r.width > 80 && r.height > 20) { b.focus(); return; }
            }
          }
        }, hasDialog);
      } catch (_) {}

      const textBeforeLink = await getComposerText(page, hasDialog);
      try {
        await page.keyboard.press('Control+End');
        await page.waitForTimeout(200);
        if (caption) await page.keyboard.type('\n\n', { delay: 40 });

        // 1) Portapapeles de Windows primero (más fiable)
        let linkClipOk = setClipboardWindows(linkUrl);
        // 2) También intentar API web
        try {
          await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://www.facebook.com' });
          await page.evaluate(async (text) => {
            try { await navigator.clipboard.writeText(text); }
            catch (_) {
              const ta = document.createElement('textarea');
              ta.value = text;
              ta.style.position = 'fixed';
              ta.style.left = '-9999px';
              document.body.appendChild(ta);
              ta.focus(); ta.select();
              document.execCommand('copy');
              ta.remove();
            }
          }, linkUrl);
          linkClipOk = true;
        } catch (_) {}

        if (linkClipOk) {
          await page.waitForTimeout(200);
          await page.keyboard.press('Control+V');
          await page.waitForTimeout(800);
          await page.keyboard.type(' ', { delay: 40 });
          await page.waitForTimeout(1500);
        }
        const after = await getComposerText(page, hasDialog);
        linkTyped = after.includes(linkUrl) || after.length > textBeforeLink.length + Math.min(10, linkUrl.length);
      } catch (_) {
        linkTyped = false;
      }

      // Respaldo: teclear la URL (funciona, aunque Facebook a veces no la deja azul)
      if (!linkTyped) {
        try {
          await focusComposer(page, hasDialog, 4000, triggerPattern);
          await page.keyboard.press('Control+End');
          await page.waitForTimeout(150);
          if (caption) await page.keyboard.type('\n\n', { delay: 30 });
          await page.keyboard.type(linkUrl, { delay: 12 });
          await page.keyboard.type(' ', { delay: 30 });
          await page.waitForTimeout(1500);
          const after2 = await getComposerText(page, hasDialog);
          linkTyped = after2.includes(linkUrl) || after2.length > textBeforeLink.length;
        } catch (_) {
          linkTyped = false;
        }
      }
    }
  }

  let textNote;
  if (!caption && !linkUrl) {
    textNote = 'No había texto para esta publicación.';
  } else if (autoTyped) {
    textNote = 'El texto ya quedó escrito automáticamente en el cuadro.';
  } else if (clipboardReady) {
    textNote = 'No se pudo escribir el texto automáticamente, pero ya está copiado en el ' +
      'portapapeles de esa misma ventana: haz clic dentro del cuadro (donde dice "Crea una ' +
      'publicación...") y presiona Ctrl+V para pegarlo.' +
      (textDebug && textDebug.infoPath ? ` (Diagnóstico guardado en: ${textDebug.infoPath})` : '');
  } else if (!caption) {
    textNote = '';
  } else {
    textNote = 'No se pudo escribir ni copiar el texto automáticamente. Cópialo tú mismo con el ' +
      'botón "Copiar texto" del panel y pégalo dentro del cuadro que se abrió.';
  }

  if (linkUrl) {
    textNote += (textNote ? ' ' : '') + (linkTyped
      ? 'El enlace se pegó aparte (solo, sin mezclarlo con el resto del texto) y se dejó un espacio después ' +
        'para que Facebook lo reconozca. Revisa en la ventana que haya quedado en azul y subrayado (o con ' +
        'tarjeta de vista previa debajo): si aún lo ves en texto plano, bórralo y pégalo tú mismo con Ctrl+V, ' +
        'y espera unos segundos sin tocar nada más antes de escribir cualquier otra cosa.'
      : 'No se pudo pegar el enlace automáticamente: agrégalo tú mismo al final, copiándolo y pegándolo ' +
        'SOLO (sin seleccionarlo junto con más texto), y espera unos segundos sin tocar nada más para que ' +
        'Facebook lo reconozca como enlace.');
  }

  if (imageDebug && imageDebug.infoPath) {
    imageWarning = `${imageWarning} (Diagnóstico guardado en: ${imageDebug.infoPath})`;
  }

  const readyStatus = (autoTyped || clipboardReady || !caption) && (!linkUrl || linkTyped) && !imageWarning
    ? 'ready_for_confirmation' : 'ready_with_warning';

  // ---------- Modo SERVIDOR (Railway): capturas en vez de ventana visible ----------
  if (IS_SERVER_MODE) {
    const shotId = `prep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const shotFile = path.join(PREPARE_SHOTS_DIR, `${shotId}.png`);
    let screenshotUrl = null;
    try {
      await page.waitForTimeout(800);
      await page.screenshot({ path: shotFile, fullPage: false });
      screenshotUrl = `/prepare-shots/${shotId}.png`;
      console.log('[browser] Captura de preparación guardada:', screenshotUrl);
    } catch (shotErr) {
      console.warn('[browser] No se pudo guardar captura:', shotErr.message);
    }

    // En servidor no dejamos la página abierta esperando clic manual.
    // El usuario confirma desde el panel viendo la captura.
    try { await page.close(); } catch (_) {}

    return {
      status: readyStatus,
      mode: 'server',
      message: `${textNote}${imageWarning ? ' ' + imageWarning : ''} ` +
        'Grupo preparado. Revisa la captura, publica en Facebook y luego pulsa «Publicar y siguiente» ' +
        '(igual que en la versión de PC). Si algo falló, usa Reintentar.',
      screenshotUrl,
      page: null,
      hasDialog: false
    };
  }

  // ---------- Modo LOCAL (PC): comportamiento original con ventana visible ----------
  // Ya está todo listo (texto pegado y/o imagen adjunta): ahora sí se trae la
  // ventana al frente, en el tamaño/estado que el usuario haya elegido en el
  // panel (maximizada, pantalla completa o miniatura), para no tener que
  // buscarla ni hacer clic para verla.
  await applyWindowMode(page, windowMode);
  await page.bringToFront().catch(() => {});
  // Igual que al abrir la pestaña: bringToFront() no es suficiente por sí solo
  // en Windows, así que se refuerza con el mismo truco de foco real.
  forceWindowFocusWindows();
  // Si el usuario activó "fijar siempre visible" en el panel, se clava la
  // ventana por encima de todo. Esto es independiente del intento de
  // SetForegroundWindow de arriba (que Windows puede negar) y no depende de
  // que se conceda el foco: por eso es la opción más confiable si el
  // bringToFront/SetForegroundWindow no está funcionando en esa PC.
  if (pinTopmost) setWindowTopmostWindows(true);

  return {
    status: readyStatus,
    mode: 'local',
    message: `${textNote}${imageWarning ? ' ' + imageWarning : ''} Revisa la publicación en la ` +
      'ventana y haz clic en "Publicar" tú mismo cuando estés conforme.',
    // No serializable por JSON (referencias internas de Playwright): quien
    // llame a esta función debe quitarlos del objeto antes de mandarlo como
    // respuesta HTTP. Sirven para poder vigilar, en segundo plano, cuándo el
    // usuario le da clic a "Publicar" dentro de esa misma ventana.
    page,
    hasDialog
  };
}

// Abre una pestaña NUEVA y prepara el grupo ahí (comportamiento de siempre
// para el botón individual "🌐 Preparar en navegador" de cada fila: las
// pestañas viejas se quedan abiertas por si el usuario no había terminado).
async function prepareGroupPost(opts) {
  const context = await getContext();
  const page = await getFreshPage(context);
  return fillGroupPost(page, opts);
}

// Quita el fijado ("des-clava") la ventana de esta app, para cuando el
// usuario quiere volver a moverla, minimizarla o dejar de verla siempre
// encima de todo. Se usa desde un botón manual del panel.
function unpinCurrentWindow() {
  setWindowTopmostWindows(false);
}

// ---------------------------------------------------------------------------
// Login remoto (solo útil en modo SERVIDOR / Railway, donde no hay ventana)
//
// El navegador del servidor es headless, así que no hay ninguna ventana donde
// iniciar sesión. Aquí se expone una pestaña de login controlable desde el
// panel: el panel muestra capturas (JPEG) y reenvía clics/teclas. También se
// puede importar la sesión pegando las cookies de Facebook.
// ---------------------------------------------------------------------------
const REMOTE_LOGIN_URL = 'https://www.facebook.com/login';
let remoteLoginPage = null;

function isServerMode() {
  return IS_SERVER_MODE;
}

async function getRemoteLoginPage() {
  if (remoteLoginPage && !remoteLoginPage.isClosed()) return remoteLoginPage;
  const context = await getContext();
  const page = await getFreshPage(context);
  await page.setViewportSize({ width: 1280, height: 900 }).catch(() => {});
  page.on('close', () => { if (remoteLoginPage === page) remoteLoginPage = null; });
  remoteLoginPage = page;
  return page;
}

async function remoteLoginState() {
  let loggedIn = false;
  try {
    const context = await getContext();
    const cookies = await context.cookies('https://www.facebook.com');
    const names = new Set(cookies.map((c) => c.name));
    loggedIn = names.has('c_user') && names.has('xs');
  } catch (_) {}
  const open = !!(remoteLoginPage && !remoteLoginPage.isClosed());
  return { loggedIn, open, url: open ? remoteLoginPage.url() : '' };
}

async function startRemoteLogin() {
  const page = await getRemoteLoginPage();
  const current = page.url();
  if (!/facebook\.com/i.test(current)) {
    await page.goto(REMOTE_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 })
      .catch(() => {});
    await page.waitForTimeout(1200);
  }
  return remoteLoginState();
}

async function remoteLoginScreenshot() {
  if (!remoteLoginPage || remoteLoginPage.isClosed()) return null;
  return remoteLoginPage.screenshot({ type: 'jpeg', quality: 70 });
}

async function remoteLoginClick(x, y) {
  const page = await getRemoteLoginPage();
  const nx = Math.max(0, Math.min(1280, Number(x) || 0));
  const ny = Math.max(0, Math.min(900, Number(y) || 0));
  await page.mouse.click(nx, ny);
}

async function remoteLoginType(text) {
  const page = await getRemoteLoginPage();
  // No se registra el texto en logs: puede ser una contraseña.
  await page.keyboard.type(String(text || '').slice(0, 500), { delay: 25 });
}

const ALLOWED_REMOTE_KEYS = new Set(['Enter', 'Tab', 'Backspace', 'Escape', 'ArrowDown', 'ArrowUp', 'Control+A']);
async function remoteLoginKey(key) {
  if (!ALLOWED_REMOTE_KEYS.has(key)) throw new Error('Tecla no permitida');
  const page = await getRemoteLoginPage();
  await page.keyboard.press(key);
}

async function remoteLoginScroll(deltaY) {
  const page = await getRemoteLoginPage();
  await page.mouse.wheel(0, Math.max(-1500, Math.min(1500, Number(deltaY) || 0)));
}

async function closeRemoteLogin() {
  if (remoteLoginPage && !remoteLoginPage.isClosed()) {
    try { await remoteLoginPage.close(); } catch (_) {}
  }
  remoteLoginPage = null;
}

// Acepta: JSON exportado por una extensión tipo "Cookie-Editor" (array de
// cookies) o el texto "nombre=valor; nombre2=valor2" de la cabecera Cookie.
async function importFacebookCookies(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Pega las cookies de Facebook primero.');

  const sameSiteMap = { no_restriction: 'None', none: 'None', lax: 'Lax', strict: 'Strict' };
  let cookies = [];

  if (text.startsWith('[') || text.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(text); } catch (_) { throw new Error('El JSON de cookies no es válido.'); }
    if (!Array.isArray(parsed)) parsed = parsed.cookies || [];
    cookies = parsed
      .filter((c) => c && c.name && c.value != null && /facebook\.com$/i.test(String(c.domain || '.facebook.com').replace(/^\./, '')))
      .map((c) => {
        const out = {
          name: String(c.name),
          value: String(c.value),
          domain: String(c.domain || '.facebook.com'),
          path: c.path || '/',
          httpOnly: !!c.httpOnly,
          secure: c.secure !== false,
        };
        const exp = c.expirationDate || c.expires;
        if (exp && Number(exp) > 0) out.expires = Math.floor(Number(exp));
        const ss = sameSiteMap[String(c.sameSite || '').toLowerCase()];
        if (ss) out.sameSite = ss;
        return out;
      });
  } else {
    cookies = text.split(';').map((p) => p.trim()).filter(Boolean).map((pair) => {
      const i = pair.indexOf('=');
      if (i < 1) return null;
      return {
        name: pair.slice(0, i).trim(),
        value: pair.slice(i + 1).trim(),
        domain: '.facebook.com',
        path: '/',
        secure: true,
        httpOnly: false,
        sameSite: 'None',
      };
    }).filter(Boolean);
  }

  const names = new Set(cookies.map((c) => c.name));
  if (!names.has('c_user') || !names.has('xs')) {
    throw new Error('Faltan las cookies "c_user" y "xs" (son las que guardan la sesión de Facebook).');
  }

  const context = await getContext();
  await context.addCookies(cookies);
  return cookies.length;
}

module.exports = {
  prepareGroupPost, fillGroupPost, listChromeProfiles, importChromeSession, setWindowTopmostWindows,
  unpinCurrentWindow, waitForPostSubmitted,
  isServerMode, startRemoteLogin, remoteLoginState, remoteLoginScreenshot, remoteLoginClick,
  remoteLoginType, remoteLoginKey, remoteLoginScroll, closeRemoteLogin, importFacebookCookies
};
