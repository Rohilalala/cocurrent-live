FROM ruby:3.4-alpine@sha256:9dcabcff41be1383e226da7504827406e535d3b694763881608240759dc68cdc
# The harness is Node; libstdc++ is what Node needs beyond this image.
COPY --from=node:24.20.0-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf /usr/local/bin/node /usr/local/bin/node
RUN apk add --no-cache libstdc++
# The project's gems go on this line too: the check has no network.
RUN gem install --no-document rspec:3.13.2 rspec_junit_formatter:0.8.0
