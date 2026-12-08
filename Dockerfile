# Pinned by digest so a retagged image cannot change a build; Dependabot proposes new digests.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build
ENV DEBIAN_FRONTEND=noninteractive
WORKDIR /app
# git fetches the pinned skills commit for package:skills; only this stage has it.
RUN apt-get update \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
# Node 26 images no longer ship Corepack, so install the pnpm version pinned in
# package.json with the bundled npm.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g --no-fund --no-audit \
  "pnpm@$(node -p "require('./package.json').packageManager.replace(/^pnpm@/, '').split('+')[0]")"
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY . .
# The deploy job writes the commit it builds to .revision; other builds record unknown.
RUN [ -s .revision ] || echo unknown > .revision
RUN pnpm run build
RUN pnpm run package:chatgpt
RUN pnpm run package:skills

# Production dependencies only, installed apart from the build's dev tooling.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS prod-deps
WORKDIR /app
# Node 26 images no longer ship Corepack, so install the pnpm version pinned in
# package.json with the bundled npm.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g --no-fund --no-audit \
  "pnpm@$(node -p "require('./package.json').packageManager.replace(/^pnpm@/, '').split('+')[0]")"
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
ENV DEBIAN_FRONTEND=noninteractive
WORKDIR /app
# Apply Debian security updates on top of the base image (notably openssl
# 3.5.6-1~deb13u2) so Inspector doesn't flag the base's stale system libs.
RUN apt-get update \
  && apt-get upgrade -y \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/scripts/check-mcp.mjs /app/scripts/run-with-doppler.mjs ./scripts/
COPY --from=build /app/dist ./dist
COPY --from=build /app/.revision ./.revision
COPY --from=build /app/chatgpt-dist ./chatgpt-dist
COPY --from=build /app/skills-dist ./skills-dist
COPY --from=build /app/deploy/generation-status ./deploy/generation-status

# Strip tooling the runtime never uses but that AWS Inspector flags via the
# base image. The server starts with `node dist/cli.js`, and production
# dependencies come from the build stage, so no package manager is needed:
#  - the bundled npm CLI, whose vendored picomatch / brace-expansion /
#    ip-address carry CVEs independent of our app dependencies.
#  - Node's C headers, present only to build native addons; their vendored
#    OpenSSL version (opensslv.h) is what Inspector reads the openssl CVEs from
#    (the Debian system openssl is already patched by the apt upgrade above).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
  /usr/local/include/node

# Select the approved UI with the image, independent of stale legacy directory settings.
ENV SYNC_CHATGPT_APP_RELEASES=/app/chatgpt-dist/releases.json
ENV NODE_ENV=production

# The base image's unprivileged user. The app files stay root-owned and read-only to it;
# it writes only to /tmp and its own home.
USER node

EXPOSE 3002
CMD ["node", "--expose-gc", "dist/cli.js", "--transport", "http", "--port", "3002"]
