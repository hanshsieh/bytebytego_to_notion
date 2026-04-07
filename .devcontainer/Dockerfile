FROM mcr.microsoft.com/devcontainers/typescript-node:1-22-bookworm

USER root
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends vim \
    && rm -rf /var/lib/apt/lists/*

USER node
RUN git config --global core.editor vim
