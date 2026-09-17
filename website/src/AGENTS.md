# Purpose
Owns the React entry point and the site-wide visual system for the Cocurrent marketing experience. Components should remain browser-native and driven by the user's scroll position.

# Run / test
From `website/`: `npm run lint` and `npm run build`.

# Debug
Inspect story progress through `--film-progress` on `.film` and scene phase/progress through `.experience__scene` data attributes. Experience owns the canvas lifecycle; ScrollFilm owns the chapter copy and progress indicator.

# Landmines
Avoid per-frame React state for geometry. Respect `prefers-reduced-motion`, preserve keyboard focus styles, and keep foreground copy readable throughout scene transitions.

# Last updated
2026-09-17
