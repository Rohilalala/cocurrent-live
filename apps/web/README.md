# Cocurrent dashboard

The browser surface for the `/pilot/v1` demo platform: sign in, see the
organization → project → membership hierarchy, read and publish project
knowledge, inspect exactly what context a member's session receives, share
files and notes, review proposals, pair a local connector, and watch the
activity the server recorded.

Zero dependencies, no build step. Plain ES modules and CSS, served statically.

## Run

The supported way is to let the Fastify service serve this directory, so the
dashboard and the API share one origin:

```
COCURRENT_PILOT_ENABLED=1 COCURRENT_PILOT_WEB_DIR=apps/web  # plus the service's own config
```

For isolated styling work only:

```
python3 -m http.server 8916 --bind 127.0.0.1
```

Every API call will fail there, visibly and correctly — the app makes no
attempt to look signed in without a server.

## What it is

A client. The server is the authority on every permission, and this app shows
what the server actually returned:

- controls the server would refuse are not offered, and refusals it does make
  are printed with the server's own error code and request id;
- a mutation that failed leaves no optimistic trace, and a refresh that failed
  is labelled rather than left as silent stale data;
- the context inspector prints the server's rendered text and its inclusion
  reason for each item, rather than reproducing the selection rules;
- a preview shows what the server would deliver — never that a Claude session
  has read it.

## What it will not do

It stores no credential: the browser session is an HttpOnly cookie, the
connector's pairing secret never reaches it, and a device credential is never
returned to the page. It does not approve a verification specification —
publishing pilot knowledge and publishing a decision note are different acts
from approving verification, and the interface keeps them apart.
