# For trying the shipyard with Node projects; see "Running with Docker" in README.md.
# The kit only: the yard and its tokens live on the /data volume, never in the image.
# Only linux/amd64 is built and tested.

FROM node:22 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY web/package.json web/package-lock.json web/
RUN npm --prefix web ci
COPY . .
RUN npm run web:build

FROM node:22
# git for the yard and checkouts; ripgrep, socat and bubblewrap for the sandbox.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ripgrep socat bubblewrap ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
# gh from GitHub's own apt repository: its install guide calls the Debian community package broken.
RUN mkdir -p -m 755 /etc/apt/keyrings \
  && curl -fsSL -o /etc/apt/keyrings/githubcli-archive-keyring.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# The base image's `node` user holds UID 1000; replace it with `shipyard`.
ARG UID=1000
RUN userdel node && rm -rf /home/node \
  && useradd --create-home --uid "$UID" shipyard \
  && mkdir /data && chown shipyard:shipyard /data

WORKDIR /app
# Dev dependencies stay: the server runs through tsx, exactly as `npm start` does, with no compile step.
COPY --from=build /app/package.json /app/package-lock.json /app/tsconfig.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/src src
COPY --from=build /app/web/dist web/dist

ENV SHIPYARD_YARD=/data/yard \
    SHIPYARD_CHECKOUTS=/data/checkouts \
    SHIPYARD_HOST=0.0.0.0
EXPOSE 4780
USER shipyard
CMD ["npm", "start"]
