# Dragonfly: build the docs (app-docs/) with Zensical and the server and web UI with the full Node image;
# run on slim as an unprivileged user.
FROM python:3.13.18-slim-trixie AS docs
ARG ZENSICAL_VERSION=0.1.6
RUN pip install --no-cache-dir --disable-pip-version-check "zensical==${ZENSICAL_VERSION}"
WORKDIR /docs
COPY app-docs ./
# --strict fails the image build on broken links or anchors.
RUN zensical build --clean --strict

FROM node:22.24.0-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
RUN npx tsc -p tsconfig.json && npx vite build --config web/vite.config.ts && npm prune --omit=dev

FROM node:22.24.0-bookworm-slim
ENV NODE_ENV=production NODE_OPTIONS=--disable-warning=ExperimentalWarning DRAGONFLY_DB=/data/dragonfly.db PORT=8080 HOST=0.0.0.0
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY --from=docs /docs/site ./docs-site
COPY package.json ./
RUN mkdir -p /data && chown node:node /data && ln -s /app/dist/main.js /usr/local/bin/dragonfly && chmod +x /app/dist/main.js /app/dist/cli.js && ln -s /app/dist/cli.js /usr/local/bin/dfly
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js", "serve"]
