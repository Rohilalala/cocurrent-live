# Cocurrent website

A clean, scroll-led landing page for Cocurrent. A pinned H.264 film is scrubbed by page progress to show separate workstreams converging through shared context and live verification.

## Run

```bash
npm install
npm run film
npm run dev
```

## Verify

```bash
npm run lint
npm run build
npm run preview -- --host 127.0.0.1
```

The film generator is deterministic and uses `sharp` plus the local `ffmpeg` binary. Reduced-motion visitors receive the generated WebP poster instead of a scrubbed video.
