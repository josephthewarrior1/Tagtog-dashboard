FROM node:24-bookworm-slim

WORKDIR /app
COPY --chown=node:node . /app
USER node
EXPOSE 19720
