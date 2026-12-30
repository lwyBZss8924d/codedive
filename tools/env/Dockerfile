# Codedive build environment: x86-64 Linux with the tools that Rattle's bootstrap and Bazel need.
FROM ubuntu@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential clang cmake pkg-config libssl-dev git curl \
      ca-certificates python3 gawk jq file procps time unzip zip xz-utils \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /usr/local/bin/bazel https://github.com/bazelbuild/bazelisk/releases/download/v1.31.0/bazelisk-linux-amd64 \
 && echo "37c6c243a5a0d2cb6a16a74012c108c47ae9eb5c0455251881e66e7f393a4ce1  /usr/local/bin/bazel" | sha256sum -c - \
 && chmod 755 /usr/local/bin/bazel
ENV CARGO_HOME=/opt/cargo
RUN install -d -o ubuntu -g ubuntu /work "$CARGO_HOME"
USER ubuntu
ENV PATH=${CARGO_HOME}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN cd /tmp && U=https://static.rust-lang.org/rustup/archive/1.28.2/x86_64-unknown-linux-gnu \
 && curl -fsSLO $U/rustup-init && curl -fsSL $U/rustup-init.sha256 | awk '{print $1 "  rustup-init"}' | sha256sum -c - \
 && chmod +x rustup-init && ./rustup-init -y --profile minimal --default-toolchain none && rm rustup-init
WORKDIR /work
