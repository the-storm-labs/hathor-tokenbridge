# Node 22.23.4: the 2026-10-21 security release (Brotli decoder RCE, TLS hostname bypass). The
# federator decompresses RPC and Hathor node responses, and holds the keys. Pinned so a rebuild
# from a stale layer cache cannot quietly ship an older Node.

# --- build: compilers, dev dependencies and sources stay in this stage -------------------------
FROM node:22.23.4-alpine3.23 AS build

WORKDIR /app/federator
COPY ./federator/package.json ./federator/package-lock.json ./
# `npm ci` alone: it installs exactly what the lockfile pins, and fails if the two disagree.
# No production dependency has an install script, so none is allowed to run.
RUN npm ci --ignore-scripts

WORKDIR /app
COPY ./bridge/abi ./bridge/abi/
COPY ./federator/ ./federator/

WORKDIR /app/federator
RUN npm run build && npm prune --omit=dev --ignore-scripts

# --- runtime: the compiled federator and its production dependencies, nothing else -------------
FROM node:22.23.4-alpine3.23

RUN apk add --no-cache su-exec \
 && mkdir -p /app/db /app/log \
 && chown -R node:node /app

WORKDIR /app/federator
COPY --from=build --chown=node:node /app/federator/package.json /app/federator/package-lock.json ./
COPY --from=build --chown=node:node /app/federator/node_modules ./node_modules
COPY --from=build --chown=node:node /app/federator/built ./built
COPY ./docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

WORKDIR /app/federator/built/federator

# The entrypoint hands the mounted volumes to `node` and then runs the command as that user.
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "./src/main.js"]
