FROM scratch AS blood-arm64
ADD --checksum=sha256:657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce \
    https://github.com/anomalyco/blood/releases/download/v0.0.28/blood-0.0.28-linux-arm64.tar.gz /blood.tar.gz

FROM scratch AS blood-amd64
ADD --checksum=sha256:6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b \
    https://github.com/anomalyco/blood/releases/download/v0.0.28/blood-0.0.28-linux-x86_64.tar.gz /blood.tar.gz

FROM blood-${TARGETARCH} AS blood

FROM oven/bun:1.4.5
RUN apt-get update \
    && apt-get install -y --no-install-recommends clang libc6-dev curl git openssl ca-certificates nodejs procps \
    && rm -rf /var/lib/apt/lists/*
RUN --mount=from=blood,target=/release \
    mkdir /opt/blood && tar -xzf /release/blood.tar.gz -C /opt/blood
ENV PATH=/opt/blood:$PATH
RUN printf '#!/bin/sh\nshift 3\nexec "$@"\n' > /usr/local/bin/mise && chmod +x /usr/local/bin/mise
WORKDIR /deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
WORKDIR /work
