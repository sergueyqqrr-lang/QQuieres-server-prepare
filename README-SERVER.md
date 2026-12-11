# QQuieres — Versión con preparación en el servidor (Railway)

Esta es una **versión separada** de la app original.

- La versión original (PC) sigue intacta: preparación con Chrome visible en tu computadora.
- Esta versión prepara las publicaciones de grupos **en Railway** (internet del servidor) y te devuelve capturas para confirmar desde el panel (PC o móvil).

## Qué cambia

| | Versión PC (original) | Esta versión (servidor) |
|--|----------------------|-------------------------|
| Preparar grupos | Chrome visible en tu PC | Chromium headless en Railway |
| Confirmación | Tú ves la ventana y publicas | Ves una captura y marcas / reintentas |
| Internet lento en la PC | Afecta la preparación | Casi no afecta (usa internet de Railway) |
| Sesión de Facebook | Perfil local `.browser-profile` | Perfil en el servidor (Volume en Railway) |

## Cómo subirla SIN tocar la versión actual

### 1. Crear un repositorio NUEVO en GitHub

1. Ve a https://github.com/new
2. Nombre sugerido: `QQuieres-server-prepare`
3. **No** marques “Add a README”
4. Crea el repositorio

### 2. Subir este código al repo nuevo

En tu PC (en la carpeta de **esta** versión):

```bash
cd QQuieres-server-prepare
git init
git add .
git commit -m "Versión con preparación de grupos en Railway"
git branch -M main
git remote add origin https://github.com/TU_USUARIO/QQuieres-server-prepare.git
git push -u origin main
```

(Usa la URL real de tu repo nuevo.)

### 3. Crear un servicio NUEVO en Railway

1. Entra a Railway → **New Project**
2. **Deploy from GitHub repo** → elige `QQuieres-server-prepare`
3. Railway detectará el `Dockerfile` y construirá con Playwright incluido

### 4. Variables de entorno (mismas que tu servicio actual)

Copia en el servicio nuevo las mismas variables que ya usas:

- `DATABASE_URL`
- `ADMIN_PASSWORD`
- `SESSION_SECRET`
- `FACEBOOK_APP_ID` / `FACEBOOK_APP_SECRET` / `FACEBOOK_REDIRECT_URI` (si aplica)
- Cualquier otra que ya tengas

### 5. Volume para no perder la sesión de Facebook

En el servicio nuevo de Railway:

1. **Settings** → **Volumes** (o “Add Volume”)
2. Monta un volumen en la ruta: `/app/.browser-profile`
3. Así la sesión de Facebook se mantiene entre reinicios

### 6. Primera vez: iniciar sesión de Facebook en el servidor

Como no hay Chrome visible, la primera vez hay que “inyectar” la sesión.

Opciones:

- **A (recomendada al inicio):** En tu PC con la versión original, inicia sesión en el perfil de automatización. Luego copia la carpeta `.browser-profile` al Volume de Railway (por SCP, o subiendo un zip y extrayéndolo una vez).
- **B:** Más adelante se puede añadir un flujo de “login remoto” con capturas.

Hasta que la sesión esté en el servidor, la preparación en grupos fallará con pantalla de login (verás la captura).

## Uso

1. Abre el panel del **servicio nuevo** (URL de Railway).
2. Crea la publicación y elige grupos como siempre.
3. Pulsa **Preparar en navegador**.
4. El servidor prepara y responde con una **captura** (`screenshotUrl`).
5. Revisas la captura:
   - Si se ve bien → publicas en Facebook desde el móvil (o marcas como hecho).
   - Si falló → Reintentar.

La interfaz aún muestra el mensaje clásico; el siguiente paso de desarrollo es mostrar la captura dentro del panel y botones “Marcar publicado / Reintentar”.

## Volver a la versión PC

Sigue usando tu servicio / repo / carpeta original. No se modificó.

## Notas técnicas

- `FORCE_SERVER_BROWSER=1` o variables `RAILWAY_*` activan el modo headless.
- Capturas en: `public/prepare-shots/` (se sirven como `/prepare-shots/....png`).
- Dockerfile basado en `mcr.microsoft.com/playwright` para no pelear con dependencias del sistema.
