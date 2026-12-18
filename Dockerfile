# One image for every backend process (migrate, api, watcher, settler).
# TypeScript runs through tsx in-process (node --import tsx), so signals reach the app directly.

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY . .
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    NODE_OPTIONS=--enable-source-maps
WORKDIR /app
COPY --from=build /app /app
USER node
# Overridden per service in docker-compose.yml.
CMD ["node", "--import", "tsx", "apps/api/src/server.ts"]
