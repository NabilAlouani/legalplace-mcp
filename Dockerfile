# Build inside the image so the repo never commits dist/.
FROM node:22-slim
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# The endpoint map: paths and field names only, never tokens or values.
COPY endpoints.json ./

# Runs as root on purpose: Railway mounts volumes as root, and the session file lives on the volume.
ENV PORT=3000
EXPOSE 3000
CMD ["node", "dist/server.js"]
