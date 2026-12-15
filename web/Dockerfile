# The page and the front door. Build from the repo root:
#   docker build -f web/Dockerfile .
# The first stage builds the page with Vite; the second is only Nginx with the
# built files and web/nginx.conf.

FROM node:22-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
ENV MONGOMS_DISABLE_POSTINSTALL=1
RUN npm ci --workspace web --include-workspace-root
COPY web/ web/
RUN npm run build --workspace web

# NGINX's own build that runs as an unprivileged user and listens on 8080.
FROM nginxinc/nginx-unprivileged:1.30-alpine
COPY web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 8080
