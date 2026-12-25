FROM alpine:edge AS builder

ARG DROPBEAR_VERSION=2026.95
ARG DROPBEAR_SHA256=931b8ed5e8f5493951af656bf0e52164e7cc49a073f8942fabb580472680ad36

RUN apk add --no-cache zig make curl tar bzip2 patch file

RUN printf '#!/bin/sh\nexec zig cc -target aarch64-linux-musl "$@"\n' > /usr/local/bin/aarch64-cc && \
    printf '#!/bin/sh\nexec zig ar "$@"\n' > /usr/local/bin/aarch64-ar && \
    printf '#!/bin/sh\nexec zig ranlib "$@"\n' > /usr/local/bin/aarch64-ranlib && \
    chmod +x /usr/local/bin/aarch64-cc /usr/local/bin/aarch64-ar /usr/local/bin/aarch64-ranlib

WORKDIR /src
RUN curl -fsSL "https://matt.ucc.asn.au/dropbear/releases/dropbear-${DROPBEAR_VERSION}.tar.bz2" -o dropbear.tar.bz2 && \
    echo "${DROPBEAR_SHA256}  dropbear.tar.bz2" | sha256sum -c - && \
    tar -xjf dropbear.tar.bz2

COPY patches/android-nonroot.patch /src/android-nonroot.patch
COPY localoptions.h /src/dropbear-${DROPBEAR_VERSION}/localoptions.h

WORKDIR /src/dropbear-${DROPBEAR_VERSION}
RUN patch -p1 < /src/android-nonroot.patch && \
    CC=aarch64-cc AR=aarch64-ar RANLIB=aarch64-ranlib \
    CFLAGS="-Os -ffunction-sections -fdata-sections" \
    LDFLAGS="-static -Wl,--gc-sections -s" \
    ./configure \
      --host=aarch64-linux-musl \
      --disable-zlib \
      --disable-syslog \
      --disable-loginfunc \
      --disable-utmp --disable-utmpx \
      --disable-wtmp --disable-wtmpx \
      --disable-lastlog \
      --disable-shadow \
      --disable-pam \
      --disable-harden && \
    make -j"$(nproc)" PROGRAMS="dropbear dropbearkey scp" STATIC=1 MULTI=1 && \
    file dropbearmulti

FROM scratch AS export
COPY --from=builder /src/dropbear-2026.95/dropbearmulti /dropbearmulti
