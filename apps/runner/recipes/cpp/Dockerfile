FROM alpine:3@sha256:28bd5fe8b56d1bd048e5babf5b10710ebe0bae67db86916198a6eec434943f8b
# The harness is Node; libstdc++ is what Node needs beyond this image.
COPY --from=node:24.20.0-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf /usr/local/bin/node /usr/local/bin/node
# The compilers, GoogleTest and the project's libraries: the check has no network.
RUN apk add --no-cache libstdc++ g++ gtest-dev
