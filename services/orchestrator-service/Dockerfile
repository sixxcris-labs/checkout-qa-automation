# Orchestrator service — multi-stage build. Build context is the repo root.

# --- deps + build ----------------------------------------------------------
FROM node:20-slim AS build
WORKDIR /app

COPY package.json package-lock.json* ./
COPY tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/orchestrator-service/package.json ./services/orchestrator-service/

RUN npm install

COPY packages/shared ./packages/shared
COPY services/orchestrator-service ./services/orchestrator-service
RUN npm run build -w packages/shared \
 && npm run build -w services/orchestrator-service

# --- runtime ---------------------------------------------------------------
FROM node:20-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json* ./
COPY packages/shared/package.json ./packages/shared/
COPY services/orchestrator-service/package.json ./services/orchestrator-service/
RUN npm install --omit=dev

COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/services/orchestrator-service/dist ./services/orchestrator-service/dist

USER node
EXPOSE 4001
CMD ["node", "services/orchestrator-service/dist/index.js"]
