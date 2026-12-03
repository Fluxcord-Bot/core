FROM node:24-trixie AS commit

WORKDIR /src

COPY .git .git

RUN git rev-parse --short HEAD > /commit

FROM node:24-trixie AS comicallylongnamefordependencies

ENV PNPM_HOME="/pnpm"

ENV PATH="$PNPM_HOME:$PATH"

# pnpm 12.25.xxxxxxxxxxxxxxxxxxx bundles tar 8 with node-gyp 12.3.0 and breaks native builds so i had to add this D:
RUN npm install -g pnpm@12.24.0

WORKDIR /app

COPY package*.json pnpm-lock.yaml pnpm-workspace.yaml ./

RUN pnpm install --prod --frozen-lockfile && rm -rf "$(pnpm store path)"

FROM node:24-trixie-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install  -y --no-install-recommends curl \
  && rm -rf /var/lib/apt/lists/*

COPY --from=comicallylongnamefordependencies /app/node_modules ./node_modules

COPY --from=mwader/static-ffmpeg:9.0.2-1 /ffmpeg /usr/local/bin/

COPY --from=commit /commit /app/.commit

COPY --exclude=.git . .

RUN sed -i 's/\r//' docker-entrypoint.sh && chmod +x docker-entrypoint.sh

EXPOSE 8080

# 200 only when BOTH bots are online, 503 otherwise (see utils/Healthcheck.js).
# Uses node -e + fetch so no curl dependency is needed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["./docker-entrypoint.sh"]

LABEL org.opencontainers.image.source https://github.com/Fluxcord-Bot/core
