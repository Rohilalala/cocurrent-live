FROM php:8.4-cli-alpine@sha256:c9d55046ede7de592a7af08e95bad3d634c9872042ecc4dfc6c86309dc7a3f0e
# The harness is Node; libstdc++ is what Node needs beyond this image.
COPY --from=node:24.20.0-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf /usr/local/bin/node /usr/local/bin/node
RUN apk add --no-cache libstdc++
# The project's Composer packages are installed here too: the check has no network.
ADD --chmod=0644 --checksum=sha256:c5b768fc9f98ab1d02415ee7738a349e19804b4dcb384905e2e4243987f539b6 \
  https://phar.phpunit.de/phpunit-13.5.6.phar /usr/local/lib/phpunit.phar
