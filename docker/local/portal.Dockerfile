FROM node:24-bookworm-slim

WORKDIR /app
COPY --chown=node:node . /app
USER node
ENV TAGTOG_BIND_HOST=0.0.0.0 TAGTOG_PORT=19720
EXPOSE 19720
CMD ["node", "server.cjs"]
