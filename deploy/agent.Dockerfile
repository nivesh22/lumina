# The agent service and the jobs worker: one image, two processes (deploy/start-agent.sh).
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contract/package.json packages/contract/
COPY backend/agent/package.json backend/agent/
RUN npm ci --workspace @lumina/contract --workspace @lumina/agent --include-workspace-root=false
COPY packages/contract packages/contract
COPY backend/agent backend/agent
RUN npm run build -w @lumina/contract && npm run build -w @lumina/agent

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app /app
COPY deploy/start-agent.sh /app/deploy/start-agent.sh
WORKDIR /app/backend/agent
CMD ["bash", "/app/deploy/start-agent.sh"]
