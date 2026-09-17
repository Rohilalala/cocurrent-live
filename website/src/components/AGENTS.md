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

## Learnings

### 2026-09-17 — Sample moving dots from the rendered path
The original film used a separate approximate interpolation for dots, so they visibly drifted off the cubic lanes. Preserve each dot's horizontal timing, find that x in the visible path buffer, and interpolate the adjacent vertices. Original cubic-reference checks and final desktop/mobile screenshots pass.

### 2026-09-17 — Render flat markers on an inverted orthographic camera
A y-down orthographic camera culled the front-facing CircleGeometry markers. Use DoubleSide for the marker materials. Final story screenshots show all unobscured markers on their lanes.

### 2026-09-17 — Match SVG dash offsets when porting to Three.js
Subtracting the negative SVG dash offset reversed the reference dash motion. Add the signed offset to Three.js line distances. The reviewer verified an SVG offset of -10 lights x10–12; final render uses the original direction.

### 2026-09-17 — Override Three.js inline display for reduced motion
Three.js createCanvasElement sets display:block inline, so normal reduced-motion CSS left the canvas visible when the preference changed. Use narrowly scoped display:none!important for reduced-motion and context-loss canvas selectors. Final browser checks pass both initial and dynamic reduced-motion states.
