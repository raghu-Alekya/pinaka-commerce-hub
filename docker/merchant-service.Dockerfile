FROM node:22-bookworm-slim

ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
WORKDIR /app

RUN corepack enable \
    && corepack prepare pnpm@11.18.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile \
    && npm install --global tsx@4.23.15

COPY tsconfig.base.json tsconfig.json ./
COPY apps/merchant-service/src ./apps/merchant-service/src
COPY libs ./libs
COPY scripts/load-env.ts ./scripts/load-env.ts

ENV NODE_ENV=production \
    MERCHANT_SERVICE_PORT=3003 \
    TYPEORM_SYNCHRONIZE=false

RUN mkdir -p /app/uploads \
    && chown -R node:node /app/uploads

USER node

EXPOSE 3003
CMD ["tsx", "apps/merchant-service/src/main.ts"]
