# Images for agent runs (planning/agent-runner.md). Build from the repository root:
#
#   docker build -f runner/sandbox.Dockerfile -t dragonfly-sandbox .                   # a run's sandbox (default)
#   docker build -f runner/sandbox.Dockerfile --target runner -t dragonfly-runner .    # the runner daemon
#
# sandbox: Node 22, git, ripgrep, dfly and Claude Code, run as an unprivileged user with nothing else. The runner
#   starts one per run (read-only root, no capabilities, only the run's folder mounted) and uses the same image for
#   the run's egress proxy (dfly egress-proxy).
# runner (optional, for machines without Node): dfly and the Docker CLI, for running `dfly runner` in a container that
#   is given the Docker socket. Usually dfly runner runs on the host instead. Only the
#   runner gets the socket; sandboxes never do.
FROM node:22.24.0-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p tsconfig.json && npm prune --omit=dev

FROM node:22.24.0-bookworm-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production NODE_OPTIONS="--disable-warning=ExperimentalWarning --disable-warning=UNDICI-EHPA"
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN chmod +x /app/dist/cli.js && ln -s /app/dist/cli.js /usr/local/bin/dfly && mkdir -p /home/run /work && chown node:node /home/run /work

FROM base AS runner
COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker
USER node
ENTRYPOINT ["dfly"]
CMD ["runner"]

FROM base AS sandbox
# Pinned: a run's tools change only when this image is rebuilt on purpose.
ARG CLAUDE_CODE_VERSION=2.1.352
RUN apt-get update \
 && apt-get install -y --no-install-recommends ripgrep procps \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force
USER node
ENV HOME=/home/run
WORKDIR /work
ENTRYPOINT ["dfly"]
CMD ["sandbox-run", "--dir", "/work"]
