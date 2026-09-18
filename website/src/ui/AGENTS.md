# Purpose
Presentation primitives for the Cocurrent product website. AmbientField is the shared cursor-reactive opening environment, CoCurrentFlow is the scroll-driven dual-ribbon installation, and ScrollVideo is the standalone scroll-scrubbed cinematic chapter; the earlier Beam and List remain unused historical components.

# Run / test
Run `npm run build` and `npm run lint` from `website/`. Inspect AmbientField across the complete opening at desktop and mobile widths, cursor response, motion toggle, and visibility suspension. Inspect CoCurrentFlow at quarter-scroll intervals, in reverse, with pointer enter/leave, offscreen, hidden, resized, and reduced motion. Inspect ScrollVideo with both the missing-source fallback and valid finite-duration local media.

# Landmines
Retain source attribution and the MIT notice in `website/THIRD_PARTY_NOTICES.md`. AmbientField and CoCurrentFlow are abstract physical environments, never product simulations. Keep motion control external, honor runtime reduced motion, and stop canvas work offscreen/in hidden tabs. CoCurrentFlow must be deterministic for identical scroll/pointer state, protect the channel between ribbons analytically, and use only a finite pointer-settling RAF. ScrollVideo must never autoplay or call `play()`: gate on finite metadata, coalesce pending seeks, clamp before the exact duration, support reverse scroll, and clean up every observer, listener, and RAF. Missing media must remain a polished short section. Do not put essential content inside canvas/video or block touch scrolling. Use bounded pixel density and no per-frame React state updates.

# Last updated
2026-09-18
