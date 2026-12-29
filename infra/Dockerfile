# Cocurrent pilot server image.
#
#   docker compose -p cocurrent-pilot -f infra/compose.product.yaml up -d --build
#
# Build context is the repository ROOT, not infra/ — see .dockerignore for what
# is deliberately kept out of every layer.

# The Docker client for the checks service, copied from Docker's own image: a static binary, so no
# package source is added to the runtime.
FROM docker:29.5.2-cli@sha256:9ba8e32bfc35a2c7ae2feb1e3241b2778ae21dee80f4dcd31d04e1cfdea86ea2 AS docker-cli

# --------------------------------------------------------------- build stage
FROM node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e AS build

# The repository pins both: .node-version says 24.20.0 and package.json's
# packageManager says pnpm@10.11.0. An image on a different pair is not the
# thing that was tested.
RUN npm install --global pnpm@10.11.0

WORKDIR /app
COPY . .

# --frozen-lockfile: the build fails rather than silently resolving a different
# dependency graph than pnpm-lock.yaml records.
RUN pnpm install --frozen-lockfile

# Only what the image runs: @cocurrent/server (the web server and, in the same build, the checks
# service) and the compare
# service) and, through its project references, @cocurrent/contracts and @cocurrent/conflicts, plus
# the dashboard it serves.
# The runner is source that Node runs as it is; the companion app is not part of this image.
RUN pnpm --filter "@cocurrent/server..." --filter @cocurrent/dashboard --sequential build

# Reinstall only what @cocurrent/server loads at run time. A --prod install over the existing tree
# leaves devDependencies behind, and an unfiltered one keeps every workspace's dependencies
# (pyright, TypeScript and React among them), so the tree is removed first. dist/ and
# migrations/ are files on disk that this does not touch.
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules \
  && pnpm install --frozen-lockfile --prod --ignore-scripts --filter "@cocurrent/server..."

# The runtime tree, listed rather than pruned: a new directory in the repository stays out of the
# image until it is named here. It keeps the workspace layout, so pnpm's node_modules symlinks stay
# valid. `pnpm deploy` would be smaller still and must NOT be used: @cocurrent/contracts reads
# specs/*.json from the repository by relative path (packages/contracts/src/schemas.ts), so
# relocating it out of the workspace layout makes the process exit on its first import.
# apps/runner is the runner's own source (checks-serve-cli.js imports it), and it reads proof/.
# src/check-harness.mjs is in it: the harness an operator starts from.
# demo/check-profile.json is the one file infra/backup-rehearsal-client.mjs reads from the image.
RUN mkdir /out \
  && cp -a --parents package.json node_modules specs demo/check-profile.json \
    apps/server/package.json apps/server/dist apps/server/migrations apps/server/node_modules \
    apps/dashboard/dist \
    apps/runner/package.json apps/runner/src apps/runner/proof \
    packages/analysis/package.json packages/analysis/dist packages/analysis/node_modules \
    packages/conflicts/package.json packages/conflicts/dist packages/conflicts/node_modules \
    packages/context/package.json packages/context/dist packages/context/node_modules \
    packages/contracts/package.json packages/contracts/dist packages/contracts/node_modules \
    /out \
  && find /out/apps/runner \( -name '*.test.mjs' -o -name fixtures \) -prune -exec rm -rf {} +

# ------------------------------------------------------------- runtime stage
FROM node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e AS runtime

ENV NODE_ENV=production
WORKDIR /app

# For the checks service (checks-serve-cli.js): git reads the starting repositories, the Docker
# client starts the check containers. The web server runs from the same image and is given neither a
# repository nor the Docker socket.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u3 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker

# The paths are the repository's: /app/apps/server/dist/pilot-serve-cli.js is the entry point and
# /app/apps/dashboard/dist is the web root.
COPY --from=build --chown=node:node /out /app
COPY infra/docker-entrypoint.sh /usr/local/bin/cocurrent-entrypoint

# The upload directory is created and owned here so that Docker gives the
# named volume mounted over it the same ownership; a volume created against a
# root-owned mountpoint would be unwritable by the non-root user below.
RUN chmod 0755 /usr/local/bin/cocurrent-entrypoint \
  && mkdir -p /var/lib/cocurrent/pilot /run/cocurrent /run/cocurrent-compare \
  && chown -R node:node /var/lib/cocurrent /run/cocurrent /run/cocurrent-compare

# The base image's uid/gid 1000 account. Nothing in this image needs root, and
# the only writable path is the upload volume above.
USER node

# Loopback inside the container is not where a published port's traffic lands,
# so the bind address is explicitly widened here and nowhere else. The host side
# is still pinned to 127.0.0.1 by infra/compose.product.yaml.
ENV COCURRENT_PILOT_ENABLED=1 \
    COCURRENT_PILOT_HOST=0.0.0.0 \
    COCURRENT_PILOT_PORT=4325 \
    COCURRENT_PILOT_DATA_DIR=/var/lib/cocurrent/pilot \
    COCURRENT_PILOT_WEB_DIR=/app/apps/dashboard/dist

EXPOSE 4325

ENTRYPOINT ["/usr/local/bin/cocurrent-entrypoint"]
CMD ["node", "apps/server/dist/pilot-serve-cli.js"]
