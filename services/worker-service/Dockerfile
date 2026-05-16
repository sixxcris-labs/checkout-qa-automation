# Worker service — built on the official Playwright image so Chromium and all
# its system dependencies are present. Build context is the repo root.

# --- build -----------------------------------------------------------------
FROM node:20-slim AS build
WORKDIR /app

COPY package.json package-lock.json* ./
COPY tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/worker-service/package.json ./services/worker-service/

RUN npm install

COPY packages/shared ./packages/shared
COPY services/worker-service ./services/worker-service
RUN npm run build -w packages/shared \
 && npm run build -w services/worker-service

# --- runtime ---------------------------------------------------------------
# The Playwright image ships the matching browser + OS deps. Keep the version
# in sync with the "playwright" version in services/worker-service/package.json.
FROM mcr.microsoft.com/playwright:v1.48.2-jammy AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json* ./
COPY packages/shared/package.json ./packages/shared/
COPY services/worker-service/package.json ./services/worker-service/
RUN npm install --omit=dev

COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/services/worker-service/dist ./services/worker-service/dist

# Artifacts directory (mounted as a volume in docker-compose).
RUN mkdir -p /app/artifacts && chown -R pwuser:pwuser /app

# The Playwright image provides the non-root "pwuser".
USER pwuser
CMD ["node", "services/worker-service/dist/index.js"]
