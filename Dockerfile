# MarketingFlow AI: web server and worker use the same image
FROM node:22-bookworm-slim
# Fonts and a headless browser for designs and PDF reports (Bangla text needs real shaping)
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-core ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
RUN mkdir -p uploads && chown -R node:node /app/uploads
USER node
EXPOSE 3000
CMD ["node", "server.js"]
