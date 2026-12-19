# GOWA (the WhatsApp server, unchanged, v10.5.0) and the relay in ONE container, so one Render service runs both.
# Only the relay's port is public; GOWA listens inside the container only (127.0.0.1:3000).
# Build from this folder:  docker build -t asads-relay .
FROM aldinokemal2104/go-whatsapp-web-multidevice:v10.5.0
USER root
RUN apk add --no-cache nodejs npm
WORKDIR /relay
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
COPY start.sh /relay/start.sh
RUN chmod +x /relay/start.sh
# GOWA keeps its files relative to /app
WORKDIR /app
ENV PORT=8080 GOWA_DEVICE=asads-eats DB_FILE=/relay/data/relay.db
EXPOSE 8080
ENTRYPOINT ["/relay/start.sh"]
