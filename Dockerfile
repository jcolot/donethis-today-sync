FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 build-essential ca-certificates unzip sqlite3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm install --ignore-scripts && npm rebuild better-sqlite3

COPY src ./src
COPY scripts ./scripts
COPY tsconfig.json ./
# Vendored cr-sqlite native extension (built from github.com/jcolot/cr-sqlite,
# the maintained superfly core). Resolved at runtime by src/crsqliteExt.ts
# per platform/arch — replaces the dead @vlcn.io/crsqlite download helper.
COPY vendor ./vendor

RUN mkdir -p /app/data

EXPOSE 4000
# Env comes from docker-compose; tsx --env-file would require a .env in the image.
CMD ["npx", "tsx", "src/server.ts"]
