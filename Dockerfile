FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 build-essential ca-certificates unzip \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
COPY scripts ./scripts
# crsqlite's own install hook uses removed `assert { type: "json" }` syntax
# and crashes on Node 22.x. Skip lifecycle scripts, patch the helper, then
# run it ourselves.
RUN npm install --ignore-scripts \
    && node scripts/patch-crsqlite.mjs \
    && (cd node_modules/@vlcn.io/crsqlite && node nodejs-install-helper.js) \
    && npm rebuild better-sqlite3

COPY src ./src
COPY tsconfig.json ./

RUN mkdir -p /app/data

EXPOSE 4000
# Env comes from docker-compose; tsx --env-file would require a .env in the image.
CMD ["npx", "tsx", "src/server.ts"]
