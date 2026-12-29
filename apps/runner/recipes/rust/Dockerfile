FROM rust:1-alpine@sha256:b5a0944c89aab9e67dfe03ffeb9accbd9fc4841c15e4c852ba85862add6bcff6
# The harness is Node; libstdc++ is what Node needs beyond this image.
COPY --from=node:24.20.0-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf /usr/local/bin/node /usr/local/bin/node
RUN apk add --no-cache libstdc++
# cargo-nextest writes the JUnit report.
RUN set -e; case "$(uname -m)" in \
      aarch64) sum=175cfa276c1a5f13e26ea45ff75fed7e97e22b38d06bcd1dd0645d9c420c6358 ;; \
      x86_64) sum=20e8811cceb5e48aadaec635b5f8429933d358ab701891f2eebb31a8e1c080a1 ;; \
    esac; \
    wget -qO /tmp/nextest.tgz "https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-0.9.154/cargo-nextest-0.9.154-$(uname -m)-unknown-linux-musl.tar.gz"; \
    echo "$sum  /tmp/nextest.tgz" | sha256sum -c -; \
    tar -xzf /tmp/nextest.tgz -C /usr/local/bin; rm /tmp/nextest.tgz
# The project's crates are fetched here too, with the check no network:
#   COPY protected/Cargo.toml protected/Cargo.lock /deps/
#   RUN cd /deps && mkdir src && touch src/lib.rs && cargo fetch --locked
ENV CARGO_TARGET_DIR=/candidate/target CARGO_NET_OFFLINE=true
