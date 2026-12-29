FROM mcr.microsoft.com/dotnet/sdk:9.0-alpine@sha256:7bfcc502abdb2483b9b8d0ada3ac2b77fb888aa1824ffe0bb2ad400bc6a9b339
# The harness is Node; libstdc++ is what Node needs beyond this image.
COPY --from=node:24.20.0-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf /usr/local/bin/node /usr/local/bin/node
RUN apk add --no-cache libstdc++
ENV NUGET_PACKAGES=/nuget DOTNET_CLI_HOME=/tmp DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_EnableDiagnostics=0
# Every package the check builds with, restored now: the check has no network.
COPY protected/tests/Tests.csproj /deps/tests/
COPY protected/lib/Shop.csproj /deps/lib/
RUN dotnet restore /deps/tests/Tests.csproj && rm -rf /deps
