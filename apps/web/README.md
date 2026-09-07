# Cocurrent web surface

A read-only companion interface for Cocurrent's two outcomes: **approved context
before coding**, and **current verification during coding**.

Zero dependencies, no build step. Plain ES modules and CSS, served statically.

## Run

```
python3 -m http.server 8916 --bind 127.0.0.1
```

then open `http://127.0.0.1:8916/index.html`.

Add `?fixtures=on` to load isolated demo fixtures. They are illustrative only,
are never records, and every screen showing them displays a banner saying so.

## What is live

Nothing, deliberately. This build makes no network request — its
Content-Security-Policy sets `connect-src 'none'`. Every view renders its real
availability with the reason it is unavailable, citing the server behaviour that
makes it so.

The demo runtime binds loopback only and is gated by an owner-only credential
that must never reach browser JavaScript. Whether a browser may participate at
all is an unresolved architecture boundary, not a settled impossibility; a
concrete minimal proposal is in `design/GATE1-TRANSPORT.md` awaiting review.

## What it will not do

It does not launch, drive or stop a coding session. It does not send or store
messages. It does not approve a specification revision — only the designated lead
does that, through a native interactive confirmation. It never makes an
unsupported write look like it succeeded.
