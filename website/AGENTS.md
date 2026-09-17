# Purpose
Owns the standalone Cocurrent marketing site and its browser-delivered assets. The current experience is a scroll-scrubbed cinematic product story built with React and Vite.

# Run / test
From `website/`: `npm install`, `npm run lint`, and `npm run build`. Preview the production build with `npm run preview -- --host 127.0.0.1`.

# Debug
Use the browser console for runtime errors and confirm `/cocurrent-convergence.mp4` and `/cocurrent-convergence.webp` return HTTP 200. Verify scroll progress at desktop and mobile sizes, and test the reduced-motion media query.

# Landmines
Keep the video muted and inline so mobile browsers can seek it. Do not add autoplay audio, dependency-heavy animation wrappers, or background network calls.

# Last updated
2026-09-17
