# Purpose
Owns reusable interaction components for the marketing site. Experience owns one Three.js renderer; ScrollFilm provides the chapter narrative and progress indicator.

# Run / test
From `website/`: `npm run lint` and `npm run build`.

# Debug
Confirm progress clamps from 0 to 1 and chapters change in both scroll directions. Scene API: `createFlowScene(host)` returns `draw(progress, pointer, phase)` and `dispose()`, with intro/story/outro phases and a full-viewport host. Match the animation reference in `scripts/generate-film.mjs`, correcting its approximate dot placement with exact path sampling.

# Landmines
Cancel animation frames and remove listeners during cleanup. Do not start unbounded loops while the component is off-screen or the document is hidden.

# Last updated
2026-09-17
