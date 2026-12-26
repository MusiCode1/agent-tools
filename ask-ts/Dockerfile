# Multi-stage Zero-Python build for native ask-web (Bun 1.5 AOT + C++ Recoll worker).
# Build from the repository root:
#   docker build -f ask-ts/Dockerfile -t ask-web:local .

FROM debian:13-slim AS builder

ARG TARGETARCH
ARG BUN_VERSION=1.5.0
ARG BUN_SHA256_AMD64=a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e
ARG BUN_SHA256_ARM64=24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159
ARG WACLI_VERSION=0.27.0
ARG WACLI_SHA256_AMD64=5ef2b0553c590454acc233fb0cfcd58fb712ece4ed33186ae341d69db877302c
ARG WACLI_SHA256_ARM64=09de1740d88423f0d9efee61511b12b36416597da427edb8e0c77b1b3cf8b590

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip g++ make \
      librecoll39-dev libxapian-dev nlohmann-json3-dev recollcmd \
 && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) bun_arch=x64; bun_sha="${BUN_SHA256_AMD64}"; wacli_sha="${WACLI_SHA256_AMD64}" ;; \
      arm64) bun_arch=aarch64; bun_sha="${BUN_SHA256_ARM64}"; wacli_sha="${WACLI_SHA256_ARM64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/bun.zip \
      "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${bun_arch}.zip"; \
    echo "${bun_sha}  /tmp/bun.zip" | sha256sum -c -; \
    unzip -q /tmp/bun.zip -d /tmp/bun; \
    install -m 0755 "/tmp/bun/bun-linux-${bun_arch}/bun" /usr/local/bin/bun; \
    rm -rf /tmp/bun /tmp/bun.zip; \
    curl -fsSLo /tmp/wacli.tgz \
      "https://github.com/openclaw/wacli/releases/download/v${WACLI_VERSION}/wacli_${WACLI_VERSION}_linux_${TARGETARCH}.tar.gz"; \
    echo "${wacli_sha}  /tmp/wacli.tgz" | sha256sum -c -; \
    mkdir -p /out; \
    tar -xzf /tmp/wacli.tgz -C /out ./wacli; \
    chmod 0755 /out/wacli; \
    rm -f /tmp/wacli.tgz

WORKDIR /src
COPY ask-ts/engine ask-ts/engine
COPY ask-ts/server ask-ts/server
COPY ask-ts/recoll-worker ask-ts/recoll-worker
COPY ask-web/static ask-web/static

RUN BUN=/usr/local/bin/bun ask-ts/server/build.sh /out/ask-web-bun \
 && make -C ask-ts/recoll-worker OUTPUT=/out/ask-recoll-worker

FROM debian:13-slim

LABEL org.opencontainers.image.source="https://github.com/MusiCode1/agent-tools" \
      org.opencontainers.image.description="Zero-Python native ask-web server (Bun 1.5 AOT + C++ Recoll worker)"

RUN apt-get update \
 && apt-get install -y --no-install-recommends librecoll39 git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && ! command -v python3 \
 && useradd --uid 1000 --create-home --shell /bin/bash user

COPY --from=builder --chmod=0755 /out/ask-web-bun /out/ask-recoll-worker /out/wacli /usr/local/bin/
COPY --from=builder /usr/share/recoll/examples/ /usr/share/recoll/examples/
COPY --from=builder /src/ask-web/static/ /opt/agent-tools/ask-web/static/

USER 1000:1000
ENV HOME=/home/user \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    ASK_RECOLL_WORKER=/usr/local/bin/ask-recoll-worker \
    ASK_WEB_STATIC=/opt/agent-tools/ask-web/static
WORKDIR /home/user
ENTRYPOINT ["/usr/local/bin/ask-web-bun"]
CMD ["serve"]
