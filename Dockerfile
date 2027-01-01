# KnockPC for a Linux server, in a container. The phone gets a command window INSIDE the container, not the screen of the PC around it.
# Start: docker compose up -d     Owner page: docker compose logs knockpc
FROM cloudflare/cloudflared:2026.12.2@sha256:1984c699f48667554b8249e4f4953bf3d217ec20a9f6974a3770fb79712087e4 AS tunnel
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 tmux && rm -rf /var/lib/apt/lists/*
COPY --from=tunnel /usr/local/bin/cloudflared /usr/local/bin/cloudflared
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY main.mjs LICENSE ./
COPY server server
COPY web web
COPY helper helper
RUN mkdir data && chown -R node:node /app && chmod 700 /app
USER node
# The owner page listens to the outside of the container only so that compose.yaml can hand it to 127.0.0.1 of your PC.
ENV KNOCKPC_NO_BROWSER=1 KNOCKPC_HELPER=terminal KNOCKPC_OWNER_LISTEN=0.0.0.0:7777 LANG=C.UTF-8 SHELL=/bin/bash
EXPOSE 7777
CMD ["node", "main.mjs"]
