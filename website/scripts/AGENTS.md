# Purpose
Owns local tooling for validating the marketing site and its animation reference. Scripts do not run in the browser.

# Run / test
From `website/`: `npm run build`, `npm run preview -- --host 127.0.0.1`, and `node scripts/verify-three.mjs http://127.0.0.1:4173`. `npm run film` only regenerates the preserved animation reference.

# Debug
For browser verification use local Chrome through Puppeteer. The preserved film generator additionally requires `ffmpeg` and `sharp`.

# Landmines
Keep geometric checks offline. Browser checks are explicit integration tests against the local preview; verify no video requests and preserve evidence of failed checks.

# Last updated
2026-09-17
