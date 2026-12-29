FROM python:3.13-alpine@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e
# The harness is Node; libstdc++ is what Node needs beyond this image.
COPY --from=node:24.20.0-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf /usr/local/bin/node /usr/local/bin/node
RUN apk add --no-cache libstdc++
# The project's dependencies go on this line too: the check has no network.
RUN pip install --no-cache-dir pytest==9.2.0
# Never run a .pyc that was saved with the sources.
ENV PYTHONPYCACHEPREFIX=/tmp/pycache PYTHONDONTWRITEBYTECODE=1
