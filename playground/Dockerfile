# Image playground publik TSIX. Build dari root repo:
#   docker build -f playground/Dockerfile -t tsix-playground .
FROM node:22-bookworm-slim AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ libudev-dev libusb-1.0-0-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Distro produksi (hanya .js, tanpa src/mirror) dari scripts/twrapper/playground.json.
RUN npm run distro:twrapper -- --recipe scripts/twrapper/playground.json --no-mirror
RUN cd distro/playground && npm ci && npm run tsix:install -- --defaults > /dev/null
RUN node -r esbuild-register playground/prepare.ts distro/playground/system.db \
    && sed -i 's|^database = .*|database = /run/tsix/system.db|' distro/playground/src/bootloader.conf \
    && rm -rf distro/playground/.mqtnl2-state distro/playground/jsix.log distro/playground/system.db-*

FROM node:22-bookworm-slim
# socat = satu-satunya jalan gateway masuk ke container (docker exec).
RUN apt-get update \
    && apt-get install -y --no-install-recommends socat libudev1 libusb-1.0-0 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/distro/playground /app
COPY playground/entrypoint.sh /entrypoint.sh
RUN sed -i 's/\r$//' /entrypoint.sh && chmod 0755 /entrypoint.sh \
    && mkdir -p /app/.mqtnl2-state /run/tsix && chmod -R go-w /app
WORKDIR /app
USER 10001:10001
ENTRYPOINT ["/entrypoint.sh"]
