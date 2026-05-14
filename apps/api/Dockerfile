FROM node:20-alpine

WORKDIR /app

# Dependencies
COPY package.json ./
COPY apps/api/package.json ./apps/api/package.json
RUN npm install --omit=dev

# Source
COPY apps/api/ ./apps/api/
COPY core/   ./core/

# Persistent data
RUN mkdir -p /app/data
VOLUME ["/app/data"]

ENV APEX_DATA_DIR=/app/data
ENV PORT=4001
EXPOSE 4001

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://localhost:4001/health > /dev/null || exit 1

CMD ["node", "apps/api/server.js"]
