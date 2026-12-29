FROM golang:1.25-alpine@sha256:1ae0735f00daffa3aaf1363a5184c0d2dc55c78e3db4ec70241cdac97bf84b59
# The harness is Node; libstdc++ is what Node needs beyond this image.
COPY --from=node:24.20.0-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf /usr/local/bin/node /usr/local/bin/node
RUN apk add --no-cache libstdc++
RUN CGO_ENABLED=0 GOBIN=/usr/local/bin go install gotest.tools/gotestsum@v1.13.0
# The project's modules are fetched here too, with the check no network:
#   COPY protected/go.mod protected/go.sum /deps/
#   RUN cd /deps && go mod download
# Go runs the programs it builds from GOTMPDIR, so it lies in the folder check.json lets run them.
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off GOFLAGS=-mod=readonly GOTMPDIR=/candidate/out GOCACHE=/candidate/out/cache
