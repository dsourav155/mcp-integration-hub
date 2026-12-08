# The hub: API, MCP over HTTP and the worker, chosen by HUB_ROLES.
# Built with dev dependencies; ships only the compiled code, production
# dependencies, migrations and config, and runs as the unprivileged node user.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base
WORKDIR /app
# pnpm comes from Corepack, at the version pinned in package.json.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
# Download pnpm once here (Corepack fetches it, and its first run fetches the
# platform binary), so the two install stages below share it instead of each
# fetching it at the same time; those downloads have no retry.
RUN pnpm --version

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm exec tsc -p tsconfig.build.json

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ENV NODE_ENV=production
WORKDIR /app
# Owned by root and read-only to the app user: the process can't modify its
# own code.
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY config ./config
USER node
EXPOSE 8080
# Tracing is registered before anything else loads, so http and pg are
# instrumented; it stays off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
CMD ["node", "--import", "./dist/obs/register.js", "dist/main.js"]
