# Imagen base con Node y dependencias para Chromium/Playwright
FROM mcr.microsoft.com/playwright:v1.61.1-jammy

WORKDIR /app

# Solo package files primero (mejor cache de capas)
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

# Resto del código
COPY . .

# Carpetas que usa el navegador en modo servidor
RUN mkdir -p .browser-profile debug-screenshots public/prepare-shots public/uploads

ENV NODE_ENV=production
ENV FORCE_SERVER_BROWSER=1
# Playwright ya trae los browsers en esta imagen; no hace falta instalar otra vez

EXPOSE 3000
CMD ["node", "server.js"]
