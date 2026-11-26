# syntax=docker/dockerfile:1

# Cocurrent pilot server image.
#
#   docker compose -p cocurrent-pilot -f infra/compose.product.yaml up -d --build
#
# Build context is the repository ROOT, not infra/ — see .dockerignore for what
# is deliberately kept out of every layer.

# --------------------------------------------------------------- build stage
FROM node:24.20.0-bookworm-slim AS build

# The repository pins both: .node-version says 24.20.0 and package.json's
# packageManager says pnpm@10.11.0. An image on a different pair is not the
# thing that was tested.
RUN npm install --global pnpm@10.11.0

WORKDIR /app
COPY . .

# --frozen-lockfile: the build fails rather than silently resolving a different
# dependency graph than pnpm-lock.yaml records.
RUN pnpm install --frozen-lockfile

# Only what pilot-serve-cli.js actually loads: @cocurrent/server and, through
# its project reference, @cocurrent/contracts, plus the dashboard it serves.
# The runner and companion apps are not part of this image.
RUN pnpm --filter "@cocurrent/server..." --filter @cocurrent/dashboard --sequential build

# Drop the build toolchain: 154 MB of virtual store down to 16 MB. dist/ and
# migrations/ are files on disk that neither step touches, so this shrinks
# node_modules without rebuilding what was just built.
#
# Both halves are needed, in this order. The install re-links the tree without
# devDependencies but leaves their contents in node_modules/.pnpm; the prune is
# what deletes those, and on its own — against a tree still linked for
# development — it reports "already up to date" and deletes nothing.
# confirmModulesPurge=false is load-bearing too: switching an existing tree to
# --prod makes pnpm ASK before rewriting node_modules, and on a non-TTY build
# that unanswered prompt silently leaves every devDependency linked.
#
# `pnpm deploy` would produce a smaller tree still and must NOT be used:
# @cocurrent/contracts reads specs/*.json from the repository by relative path
# (packages/contracts/src/schemas.ts), so relocating it out of the workspace
# layout makes the process exit on its first import.
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --config.confirmModulesPurge=false \
  && pnpm prune --prod

# ------------------------------------------------------------- runtime stage
FROM node:24.20.0-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

# The whole workspace, at the same path, so pnpm's node_modules symlinks stay
# valid and @cocurrent/contracts still finds /app/specs. This also keeps the
# documented paths intact: /app/apps/server/dist/pilot-serve-cli.js is the entry
# point and /app/apps/dashboard/dist is the web root, exactly as in the
# repository. The dashboard is built in the build stage above; its dist/ is the
# artifact.
COPY --from=build --chown=node:node /app /app
COPY infra/docker-entrypoint.sh /usr/local/bin/cocurrent-entrypoint

# The upload directory is created and owned here so that Docker gives the
# named volume mounted over it the same ownership; a volume created against a
# root-owned mountpoint would be unwritable by the non-root user below.
RUN chmod 0755 /usr/local/bin/cocurrent-entrypoint \
  && mkdir -p /var/lib/cocurrent/pilot \
  && chown -R node:node /var/lib/cocurrent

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
