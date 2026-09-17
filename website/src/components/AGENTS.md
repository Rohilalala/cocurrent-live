# Purpose
Owns reusable interaction components for the marketing site. The scroll film component coordinates viewport progress, video seeking, chapter state, and its accessible fallback.

# Run / test
From `website/`: `npm run lint` and `npm run build`.

# Debug
Confirm the film receives metadata, scroll progress clamps from 0 to 1, and chapter changes occur at the declared thresholds. Test with JavaScript throttling to expose seek races.

# Landmines
Cancel animation frames and remove listeners during cleanup. Do not start unbounded loops while the component is off-screen or the document is hidden.

# Last updated
2026-09-17
