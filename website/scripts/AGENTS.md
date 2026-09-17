# Purpose
Owns reproducible local tooling for generating and validating marketing-site media. Generated assets are committed under `public/`; the scripts do not run in the browser.

# Run / test
From `website/`: `npm run film` regenerates the scroll film and poster. Then run `npm run build` and preview the site.

# Debug
Confirm `ffmpeg` is on `PATH` and `sharp` is installed through `npm install`. The generator reports frame progress and exits non-zero when encoding fails.

# Landmines
Keep generated output deterministic and free of external network calls. Preserve frequent keyframes for responsive scroll seeking and use browser-compatible H.264/yuv420p output.

# Last updated
2026-09-17
