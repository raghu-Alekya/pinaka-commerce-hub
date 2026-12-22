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
COPY apps ./apps
COPY libs ./libs
COPY connectors ./connectors
COPY packages ./packages
COPY tools ./tools
COPY scripts ./scripts

ARG APP_NAME
ARG APP_PORT
ENV APP_NAME=${APP_NAME} \
    NODE_ENV=production \
    TYPEORM_SYNCHRONIZE=false

EXPOSE ${APP_PORT}
USER node
CMD ["sh", "-c", "exec tsx apps/${APP_NAME}/src/main.ts"]
