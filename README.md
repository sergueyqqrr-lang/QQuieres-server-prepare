# Panel de Publicación — Facebook e Instagram

App web para programar y publicar por lotes en Páginas de Facebook y cuentas de Instagram Business, usando la API oficial de Meta (Graph API).

> **Sobre grupos de Facebook:** Meta no permite publicación automatizada en grupos vía API para apps de terceros (ni siquiera en tus propios grupos). Por eso esta herramienta cubre **Páginas** de Facebook e Instagram, que sí tienen soporte oficial completo. Publicar en grupos seguirá siendo manual o mediante herramientas internas de Meta Business Suite.

---

## 1. Instalación

Requiere **Node.js 18 o superior** y una base de datos Postgres (gratis en [Supabase](https://supabase.com) — ver sección 7 para los pasos completos de cómo crearla).

```bash
cd social-publisher
npm install
cp .env.example .env
```

Abre el archivo `.env` que se creó y cambia estos valores:
- `ADMIN_PASSWORD`: la contraseña que usarás para entrar al panel. Solo quien la conozca puede publicar.
- `SESSION_SECRET`: una clave secreta larga y aleatoria. Puedes generar una con:
  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```
- `DATABASE_URL`: la dirección de conexión de tu base de datos en Supabase (sección 7, Paso 1).

Antes de arrancar la app por primera vez, puedes correr `node scripts/test-db.js` para confirmar que la conexión a la base de datos funciona.

Luego inicia el servidor:

```bash
npm start
```

Abre `http://localhost:3000` — te pedirá la contraseña antes de dejarte entrar.

---

## 1.0 Acceso al panel y galería pública

- **`/` (panel completo)**: requiere iniciar sesión con `ADMIN_PASSWORD`. Aquí conectas cuentas, escribes y programas publicaciones. Solo tú debes conocer esta contraseña.
- **`/galeria.html` (galería pública)**: **no** pide contraseña — cualquier persona puede abrirla. Es la página que debes usar como el "enlace de tu galería" en tus publicaciones, porque solo muestra imágenes y textos de publicaciones ya publicadas, nunca tokens ni cuentas conectadas.
- Puedes cerrar sesión con el botón "Cerrar sesión" en la esquina superior del panel.

---

## 1.1 Abrirlo como una app (sin usar la terminal cada vez)

Dentro de la carpeta hay un archivo `iniciar-panel.bat`. Haciendo doble clic en él:
- Inicia el servidor automáticamente
- Abre tu navegador en `http://localhost:3000` solo

Para tenerlo como ícono en el escritorio:
1. Click derecho sobre `iniciar-panel.bat`
2. **Enviar a → Escritorio (crear acceso directo)**
3. En el escritorio, puedes renombrar ese acceso directo a "Panel de Publicaciones" y darle clic derecho → Propiedades → Cambiar icono, si quieres ponerle un ícono distinto al genérico.

Para **cerrar** el panel, simplemente cierra la ventana negra (terminal) que se abrió — eso apaga el servidor.

---

## 2. Obtener acceso a la API de Meta (paso obligatorio)

Para que la app pueda publicar en tu nombre necesitas credenciales reales de Meta. Resumen del proceso:

### 2.1 Crear una app en Meta for Developers
1. Ve a https://developers.facebook.com/apps y crea una app de tipo **Business**.
2. Añade el producto **Facebook Login** y **Graph API**.

### 2.2 Configurar el producto "Facebook Login for Business"
1. En tu app, añade el producto **Facebook Login for Business** (o "Facebook Login" clásico).
2. En su configuración, agrega en **"URIs de redireccionamiento válidos"** la URL de callback de tu panel:
   - En local: `http://localhost:3000/api/facebook/callback`
   - En producción: `https://tu-dominio.com/api/facebook/callback`
3. Copia el **App ID** y el **App Secret** (Configuración básica de la app) y pégalos en tu `.env` como `FACEBOOK_APP_ID` y `FACEBOOK_APP_SECRET`. Si usas una URL de producción, define también `FACEBOOK_REDIRECT_URI` con esa misma URL de callback.

### 2.3 Conectar automáticamente (recomendado)
Con las variables de entorno anteriores configuradas y el servidor corriendo:
1. Entra al panel y en "Cuentas conectadas" haz clic en **"Conectar con Facebook"**.
2. Autoriza los permisos solicitados (páginas + Instagram vinculado).
3. El panel te redirige de vuelta y agrega automáticamente **todas** tus Páginas administradas (y sus cuentas de Instagram Business vinculadas, si las tienen) con Page Access Tokens que **no caducan** mientras no revoques el permiso — sin copiar ni pegar ningún token a mano.
4. Si más adelante creas una Página nueva o conectas otra cuenta de Instagram, vuelve a hacer clic en "Conectar con Facebook": se agregan las nuevas y se actualizan los tokens de las que ya tenías (no se duplican).

> Nota técnica: por dentro, el panel intercambia el código de autorización por un token de usuario, lo convierte en uno de larga duración (`fb_exchange_token`) y llama a `GET /me/accounts` para obtener los tokens de cada Página — el mismo proceso descrito en la documentación oficial: https://developers.facebook.com/docs/pages/access-tokens

### 2.4 Alternativa manual (si prefieres no dar permisos amplios)
También puedes seguir añadiendo cuentas a mano con "+ Manual":
1. Ve a **Graph API Explorer** (developers.facebook.com/tools/explorer), selecciona tu app y tu Página, concede `pages_show_list`, `pages_manage_posts`, `pages_read_engagement`, y copia el **Page Access Token**.
2. El **Page ID** está en la configuración de tu Página, o vía `GET /me/accounts`.
3. Para Instagram, tu cuenta debe ser Business/Creator y estar vinculada a la Página; el **Instagram Business Account ID** se obtiene con `GET /{page-id}?fields=instagram_business_account`, y se usa el mismo Page Access Token (con permiso `instagram_content_publish`).
4. En "Cuentas conectadas → + Manual", pega Plataforma, Nombre, ID y Access Token.

---

## 3. Uso

- **Individual**: escribe el texto, imagen (opcional, URL pública), fecha/hora, selecciona cuentas destino y programa.
- **Por lotes**: pega varias líneas con formato `texto | url_imagen | fecha_hora`, selecciona cuentas y programa todo el lote de una vez.
- El **scheduler** revisa cada minuto las publicaciones pendientes y las publica automáticamente cuando llega su hora — no necesitas tener el navegador abierto, solo el servidor corriendo.
- Puedes forzar la publicación inmediata de un post vía API: `POST /api/posts/:id/publish-now`.

---

## 4. Notas importantes

- Los **Access Tokens caducan**. Vigila la fecha de expiración y renuévalos (Meta permite tokens de página que no caducan si sigues el flujo correcto de "never-expiring page token").
- Las **imágenes deben ser URLs públicas accesibles** (no rutas locales); puedes subirlas a tu propio hosting, S3, Cloudinary, etc.
- Instagram **exige imagen** para poder publicar (no permite posts de solo texto vía API).
- Ya tiene login: solo quien conozca `ADMIN_PASSWORD` puede entrar a `/` y publicar. Usa siempre HTTPS en producción (ver sección 6) para que la contraseña viaje cifrada.
- Considera además: cifrado de los tokens en la base de datos y backups periódicos de tu base de datos en Supabase (desde su panel: Database → Backups).
- Límites de la API: Meta aplica rate limits por app/usuario; si programas volúmenes muy altos, espacia las publicaciones o solicita mayor límite en tu app.

---

## 5. Estructura del proyecto

```
social-publisher/
├── server.js             # servidor Express (rutas públicas, login y panel protegido)
├── db.js                 # conexión a la base de datos Postgres (Supabase)
├── scheduler.js           # cron que publica automáticamente
├── middleware/
│   └── auth.js            # login por sesión (cookie firmada), sin dependencias externas
├── services/
│   └── metaGraph.js       # llamadas a la Graph API de Meta
├── routes/
│   ├── accounts.js         # protegida por login
│   ├── posts.js            # protegida por login
│   ├── settings.js         # protegida por login (enlace de la galería)
│   ├── auth.js             # login / logout (pública)
│   └── public.js           # datos de la galería pública (sin datos sensibles)
└── public/                 # panel (HTML/CSS/JS)
    ├── index.html           # panel completo, requiere login
    ├── login.html           # pantalla de login
    └── galeria.html          # galería pública, sin login
```

---

## 6. Publicar en grupos de Facebook (semi-automático con navegador)

Como se explicó arriba, Meta no permite publicar en grupos vía API. Para ese caso, el panel
puede abrir una ventana real de Chromium (con **Playwright**) que:

1. Mantiene tu sesión de Facebook guardada (solo inicias sesión la primera vez).
2. Va directo al grupo del destino manual que elegiste.
3. Escribe el texto de la publicación en el cuadro correspondiente.
4. Sube la imagen, si la publicación tiene una.
5. **Se detiene ahí.** No hace clic en "Publicar" — eso lo haces tú, revisando todo primero
   en la propia ventana del navegador.

### Instalación (una sola vez)

```bash
npm install
```

> **Nota:** esta función usa el **Google Chrome que ya tengas instalado** en tu PC
> (no descarga un navegador aparte). Si no tienes Chrome instalado, descárgalo de
> https://www.google.com/chrome/ antes de usar el botón de abajo.
> (Si en tu país el paso `npx playwright install chromium` da un error de
> "Access denied" / "not available in your location", no hace falta: no es
> necesario correr ese comando con esta configuración).

### Subir la foto directamente desde tu PC

Ya no hace falta tener la imagen alojada en algún sitio con URL pública. En el formulario
de "Nueva publicación", debajo del campo "URL de imagen" hay un botón para **elegir un
archivo desde tu computadora** (JPG, PNG, GIF o WEBP, hasta 15 MB). Al seleccionarlo:

- Se sube automáticamente al panel.
- Se rellena solo el campo "URL de imagen" con la ubicación local generada.
- Aparece una vista previa debajo.

Puedes seguir usando el campo de URL normalmente si prefieres enlazar una imagen que ya
está en internet — son dos formas de llenar el mismo campo, usa la que te convenga.

### Uso

En la checklist de destinos de cada publicación, los destinos marcados como "📘 Grupo FB"
muestran un botón **"🌐 Preparar en navegador"**. Al hacer clic:

- Se abre (o reutiliza) una ventana de Chromium.
- Si nunca has iniciado sesión ahí, el panel te lo indica: inicia sesión manualmente en esa
  ventana y vuelve a intentarlo (la sesión queda guardada en la carpeta `.browser-profile/`
  de este proyecto, que no se sube al repositorio).
- Cuando el texto y la imagen queden listos, revisa la publicación y haz clic en
  "Publicar" tú mismo.
- Luego marca la casilla de la checklist como de costumbre para dejar constancia de que
  ya publicaste ahí.

### Notas importantes

- Esta automatización simula lo que harías manualmente (escribir y adjuntar), no usa
  ninguna API no oficial ni credenciales ajenas — usa tu propia sesión, tal como si
  tú mismo abrieras el navegador.
- El clic final de "Publicar" siempre queda en tus manos: así puedes revisar que todo
  esté correcto y decides cuándo publicar realmente.
- Si Facebook cambia el diseño de su interfaz o tu cuenta está en otro idioma, es posible
  que la ubicación automática del cuadro de texto falle; en ese caso el panel te avisa y
  puedes escribir/pegar el texto a mano en la misma ventana que ya se abrió.
- Evita automatizar muchos grupos en muy poco tiempo seguido: publicar en ráfaga en varios
  grupos puede activar los sistemas de detección de spam de Facebook y arriesgar tu cuenta,
  automatizado o no.

---

## 7. Publicar el panel en un dominio real

Para que el enlace de tu galería funcione para cualquier persona (no solo en tu computadora), necesitas subir este panel a un servicio de hosting con dominio propio y HTTPS.

**Importante:** esta app abre una ventana de navegador VISIBLE en tu propia computadora para que revises y le des clic a "Publicar" tú mismo. Esa parte (preparar/publicar posts) sigue corriendo siempre en tu PC — no se puede mover a un servidor remoto, porque ahí nadie vería esa ventana. Lo que sí se puede (y conviene) mover a un hosting es la **galería pública**, para que tenga un enlace fijo y funcione aunque tu PC esté apagada.

Para que ambas partes (tu PC y el hosting) muestren siempre los mismos datos, la app usa una base de datos compartida en internet en vez de un archivo local. Se usa **Supabase** (Postgres gratis, no se borra solo) + **Render** (para correr la app y servir la galería).

### Paso 1: crea la base de datos en Supabase

1. Entra a [supabase.com](https://supabase.com) y crea una cuenta gratis.
2. Crea un **New Project** (elige una contraseña de base de datos y guárdala).
3. Ve a **Project Settings → Database → Connection string**, pestaña **URI**, y copia esa dirección completa (empieza con `postgresql://...`). Esa es tu `DATABASE_URL`.
4. Pégala en tu `.env` local, en la variable `DATABASE_URL`.
5. Corre `node scripts/test-db.js` desde esta carpeta para confirmar que la conexión funciona y las tablas se crean correctamente antes de seguir.

### Paso 2: sube la app a Render

1. Sube esta carpeta a un repositorio de GitHub (puede ser privado).
2. En [render.com](https://render.com), crea un **New Web Service** y conéctalo a tu repositorio.
3. Configuración:
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
4. En la pestaña **Environment**, agrega las variables de tu `.env`: `ADMIN_PASSWORD`, `SESSION_SECRET`, y **la misma** `DATABASE_URL` que usaste en el paso 1 (así Render y tu PC leen/escriben la misma base de datos).
5. Al terminar el despliegue, Render te da una URL tipo `https://tu-panel.onrender.com`. ✅ Esa es la dirección que verá tu "Enlace público a la galería" — se detecta sola, no necesitas configurarla a mano.
6. Nota del plan gratis de Render: si nadie visita la galería por un rato, el servicio "se duerme"; la primera visita después tarda unos 30-60 segundos en despertar. Después funciona normal.

### Cómo queda funcionando

- Tú sigues usando la app en tu propia PC (`npm start` local) para preparar y publicar posts con la ventana de navegador visible, exactamente igual que antes.
- Como tu PC y Render usan la misma `DATABASE_URL`, cualquier post que publiques localmente aparece automáticamente en la galería pública de Render — no hay que sincronizar nada a mano.
- El enlace que compartes en tus publicaciones de Facebook es el de Render (`https://tu-panel.onrender.com/galeria.html`), que funciona siempre, sin depender de que tu PC esté encendida. 

### Después de desplegar

1. Abre `https://tu-dominio/` e inicia sesión con tu `ADMIN_PASSWORD`.
2. Revisa el panel de "Galería de publicaciones": el campo "Enlace público a la galería" ya debería mostrar automáticamente `https://tu-dominio/galeria.html`.
3. Al crear una publicación, marca "🖼️ Usar enlace de mi galería" y ese enlace quedará en la publicación de Facebook/Instagram, apuntando a tu galería pública real.
