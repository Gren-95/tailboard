# Stage 1: build Tailwind CSS
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json .
RUN npm install

COPY tailwind.config.js .
COPY src/input.css src/input.css
COPY src/public/index.html src/public/index.html
# Bundled fallback served by /api/favicon when no custom favicon was uploaded.
# Without it the top-left logo button rendered as an empty box.
COPY src/public/default-favicon.png src/public/default-favicon.png

# Vendor the Bootstrap Icons sprite (MIT) so the UI works with no external
# requests — this dashboard is expected to run on isolated networks.
RUN cp node_modules/bootstrap-icons/bootstrap-icons.svg src/public/bootstrap-icons.svg \
 && cp node_modules/bootstrap-icons/LICENSE src/public/bootstrap-icons.LICENSE

RUN npx tailwindcss -i src/input.css -o src/public/style.css --minify

# Stage 2: lean runtime image
FROM node:22-alpine
WORKDIR /app

# su-exec is used by the entrypoint to drop from root → node after fixing /data ownership
RUN apk add --no-cache su-exec

COPY package.json .
RUN npm install --omit=dev

COPY src/server.js src/identity.js src/
COPY --from=builder /app/src/public src/public
COPY entrypoint.sh /entrypoint.sh

RUN mkdir -p /data/icons && chmod +x /entrypoint.sh

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

# Entrypoint runs as root, chowns /data, then exec's as node
ENTRYPOINT ["/entrypoint.sh"]
