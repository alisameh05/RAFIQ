FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
WORKDIR /app
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=
ENV NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY}
COPY package.json package-lock.json ./
RUN npm install --global npm@11.19.1 && npm ci
COPY app ./app
COPY public ./public
COPY scripts ./scripts
COPY tests ./tests
COPY playwright.config.ts tsconfig.json proxy.ts ./
RUN npm run build && npm run typecheck \
    && mkdir -p /app/.next/cache/images && chown -R node:node /app/.next/cache
USER node
ENV NODE_ENV=production
CMD ["npm", "start", "--", "--hostname", "0.0.0.0"]
