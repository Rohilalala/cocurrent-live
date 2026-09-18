# Purpose
Owns the React entry point and visual system for Cocurrent's short editorial product website. `App.jsx` composes the shared ambient opening, bounded dark fragment playground, co-current flow installation, standalone scroll-video chapter, pilot-agent chapter, and private close; `index.css` owns the responsive typography and chapter rhythm.

# Run / test
From `website/`: run `npm run lint` and `npm run build`.

# Debug
Verify `prefers-reduced-motion` updates at runtime, document visibility and pause state, pointer capture cleanup, arrow-key clamping, ResizeObserver fragment reset, co-current idle flow/forward and reverse synchronization/scroll-speed damping, focus visibility, and section anchors. Run `node --test scripts/animation-scheduler.test.mjs`. For scroll media, verify missing-asset fallback motion, valid metadata, forward/reverse progress, pending-seek coalescing, safe final-frame clamping, resize/visibility changes, and cleanup. Test 1440, 820, 390, and 320 pixel widths without relying on hidden overflow.

# Landmines
Do not reintroduce dashboard chrome, session explorers, logs, routers, nodes, beams, connection lines, fake product state, or request-access controls. Keep pointer interaction optional: fragments require keyboard movement and Reset; CoCurrentFlow uses continuous forward time for motion, scroll position only for reversible synchronization, absolute scroll velocity only for a damped speed boost, and bounded pointer displacement as a secondary input. Its ribbons must remain distinct at every synchronization value. Motion must stop for reduced-motion visitors and when the relevant canvas is hidden or paused. ScrollVideo must not use autoplay, `play()`, or per-scroll React state. Preserve unused legacy components rather than rewriting them into the active page.

# Last updated
2026-09-18
