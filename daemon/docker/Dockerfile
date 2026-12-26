# SPDX-License-Identifier: GPL-3.0-only
#
# Target build image matching BMW iDrive 7 MGU userland:
# Ubuntu 18.04 amd64 (GCC 7.5 / libstdc++ 6.0.24 / glibc 2.27), pinned to the
# amd64 manifest digest, plus the Rust toolchain pinned in rust-toolchain.toml.
FROM ubuntu:18.04@sha256:dca176c9663a7ba4c1f0e710986f5a25e672842963d95b960191e2d9f7185ebe

ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH \
    RUST_TOOLCHAIN=1.90.0

RUN for i in 1 2 3 4 5 6; do \
      apt-get update -q \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
           ca-certificates curl g++ gcc make binutils python3 \
      && break; \
      [ "$i" = 6 ] && exit 1; sleep 30; \
    done \
 && rm -rf /var/lib/apt/lists/*

# Install pinned Rust toolchain targeting x86_64-unknown-linux-gnu (glibc 2.27).
RUN curl -fsSL https://sh.rustup.rs -o /tmp/rustup-init.sh \
 && sh /tmp/rustup-init.sh -y --no-modify-path \
      --default-toolchain "${RUST_TOOLCHAIN}" \
      --profile minimal \
      --component clippy \
 && rm -f /tmp/rustup-init.sh \
 && chmod -R a+rwX /usr/local/rustup /usr/local/cargo

# Preload matching the iDrive 7 head unit's libstdc++.so.6, whose
# std::condition_variable constructor configures CLOCK_MONOTONIC on its
# pthread_cond_t. Used by x86 Docker tests to catch accidental realtime waits.
RUN printf '%s\n' \
      '#include <pthread.h>' \
      'static void init_monotonic(void *cv) {' \
      '    pthread_condattr_t attr;' \
      '    pthread_condattr_init(&attr);' \
      '    pthread_condattr_setclock(&attr, CLOCK_MONOTONIC);' \
      '    pthread_cond_init((pthread_cond_t *)cv, &attr);' \
      '    pthread_condattr_destroy(&attr);' \
      '}' \
      'void _ZNSt18condition_variableC1Ev(void *cv) { init_monotonic(cv); }' \
      'void _ZNSt18condition_variableC2Ev(void *cv) { init_monotonic(cv); }' \
      > /tmp/unit_cv_monotonic.c \
 && printf 'GLIBCXX_3.4.11 {\n  global: _ZNSt18condition_variableC1Ev; _ZNSt18condition_variableC2Ev;\n  local: *;\n};\n' \
      > /tmp/unit_cv_monotonic.map \
 && gcc -O2 -shared -fPIC -Wl,--version-script=/tmp/unit_cv_monotonic.map \
      /tmp/unit_cv_monotonic.c -o /usr/local/lib/libunit_cv_monotonic.so -lpthread \
 && rm -f /tmp/unit_cv_monotonic.c /tmp/unit_cv_monotonic.map
