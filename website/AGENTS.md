# Purpose
Owns the standalone Cocurrent marketing site and its browser-delivered assets. React, Vite, and one Three.js canvas present a clean, scroll-driven product story.

# Run / test
From `website/`: `npm install`, `npm run lint`, and `npm run build`. Preview the production build with `npm run preview -- --host 127.0.0.1`.

# Debug
Inspect `.experience__scene` data attributes for phase, progress, and renderer readiness. Verify desktop/mobile scrolling, reverse scrolling, reduced motion, and the static fallback when WebGL is unavailable.

# Landmines
Preserve the original four-lane film choreography in Three.js. Keep dots on their actual line geometry. The active page does not load video; maintain accessible HTML text and static fallbacks.

# Last updated
2026-09-17
