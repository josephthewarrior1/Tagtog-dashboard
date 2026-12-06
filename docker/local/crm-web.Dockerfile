FROM node:20

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund && chown node:node /app
COPY --chown=node:node next.config.js tsconfig.json postcss.config.js tailwind.config.js ./
COPY --chown=node:node app ./app
COPY --chown=node:node components ./components
COPY --chown=node:node lib ./lib
COPY --chown=node:node public ./public
COPY --chown=node:node styles ./styles

ENV NEXT_TELEMETRY_DISABLED=1
USER node
EXPOSE 19743
CMD ["node", "node_modules/next/dist/bin/next", "dev", "--webpack", "-p", "19743"]
