# The API image. Build from the repo root:
#   docker build -f api/Dockerfile .
# Two stages: the first has TypeScript and compiles the code, the second has
# only Node, the API's runtime packages and the compiled JavaScript.

FROM node:22-trixie-slim AS build
WORKDIR /app
# The lock file covers all workspaces, so every workspace's package.json must be
# there for `npm ci` to accept it. Copied before the code so this layer is
# reused while the packages do not change.
COPY package.json package-lock.json tsconfig.json ./
COPY api/package.json api/
COPY web/package.json web/
# A test-only package; its install step would download a MongoDB server.
ENV MONGOMS_DISABLE_POSTINSTALL=1
RUN npm ci --workspace api --include-workspace-root
COPY api/ api/
COPY scripts/seed.ts scripts/
RUN npm run build --workspace api

FROM node:22-trixie-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
# Runtime packages only. bcrypt ships a prebuilt binary for linux-x64, so
# nothing is compiled here.
RUN npm ci --workspace api --omit=dev && npm cache clean --force
COPY --from=build /app/api/dist api/dist
WORKDIR /app/api
# The node image's own unprivileged user: the code cannot change itself.
USER node
EXPOSE 4000
# Seed a journey from inside the container: node dist/scripts/seed.js
CMD ["node", "dist/api/src/server.js"]
