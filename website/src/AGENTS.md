# Purpose
Owns the React entry point and the site-wide visual system for the Cocurrent marketing experience. Components should remain browser-native and driven by the user's scroll position.

# Run / test
From `website/`: `npm run lint` and `npm run build`.

# Debug
Inspect scroll progress through the `--film-progress` custom property on `.film`. Check that video metadata loads before seeking and that the poster remains visible if it does not.

# Landmines
Avoid per-frame React state for video seeking. Respect `prefers-reduced-motion`, preserve keyboard focus styles, and keep foreground copy readable at every video frame.

# Last updated
2026-09-17
