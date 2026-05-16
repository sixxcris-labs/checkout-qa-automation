# API Gateway — multi-stage build.
# Build context is the repo root (see docker-compose.yml) so workspace deps resolve.

# --- deps + build ----------------------------------------------------------
FROM node:20-slim AS build
WORKDIR /app

# Copy manifests first for better layer caching.
COPY package.json package-lock.json* ./
COPY tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/api-gateway/package.json ./services/api-gateway/

RUN npm install

# Copy sources and build shared + service.
COPY packages/shared ./packages/shared
COPY services/api-gateway ./services/api-gateway
RUN npm run build -w packages/shared \
 && npm run build -w services/api-gateway

# --- runtime ---------------------------------------------------------------
FROM node:20-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json* ./
COPY packages/shared/package.json ./packages/shared/
COPY services/api-gateway/package.json ./services/api-gateway/
RUN npm install --omit=dev

COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/services/api-gateway/dist ./services/api-gateway/dist

# Run as the built-in non-root user.
USER node
EXPOSE 4000
CMD ["node", "services/api-gateway/dist/index.js"]
