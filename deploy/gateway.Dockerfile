# The gateway: the only public service.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contract/package.json packages/contract/
COPY backend/gateway/package.json backend/gateway/
RUN npm ci --workspace @lumina/contract --workspace @lumina/gateway --include-workspace-root=false
COPY packages/contract packages/contract
COPY backend/gateway backend/gateway
RUN npm run build -w @lumina/contract && npm run build -w @lumina/gateway

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app /app
# The Product Evaluation the eval skill writes, served at GET /evals/report.json.
COPY deploy/evals/ /app/deploy/evals/
WORKDIR /app/backend/gateway
CMD ["node", "dist/index.js"]
