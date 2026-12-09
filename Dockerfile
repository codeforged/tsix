# TSIX — image untuk menjalankan simulator dari clone bersih.
# Node >= 22.15 dibutuhkan sandbox (SEC-07, Module.registerHooks).
FROM node:22-bookworm-slim

# Modul native (better-sqlite3, serialport, node-hid, usb) di-build dari source
# bila tidak ada binary prebuilt yang cocok.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ libudev-dev libusb-1.0-0-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# sed: buang CRLF kalau repo di-checkout di Windows.
RUN sed -i 's/\r$//' docker-entrypoint.sh \
    && chmod +x docker-entrypoint.sh \
    && mkdir -p /app/data

# Database (data/tsix.db) dan bootloader.conf disimpan di volume ini.
VOLUME /app/data

# DOME (GUI web). Port default; ubah di dalam TSIX bila perlu.
EXPOSE 8080

ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["npm", "start"]
