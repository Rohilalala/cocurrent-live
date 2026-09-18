# Purpose
Owns the React entry point and visual system for Cocurrent's short editorial product website. `App.jsx` composes the shared ambient opening, bounded dark fragment playground, co-current flow installation, standalone scroll-video chapter, pilot-agent chapter, and private close; `index.css` owns the responsive typography and chapter rhythm.

# Run / test
From `website/`: run `npm run lint` and `npm run build`.

# Debug
Verify `prefers-reduced-motion` updates at runtime, document visibility and ambient pause state across `.opening-environment`, pointer capture cleanup, arrow-key clamping, ResizeObserver fragment reset, co-current forward/reverse scroll geometry, focus visibility, and section anchors. For scroll media, verify missing-asset fallback, valid metadata, forward/reverse progress, pending-seek coalescing, safe final-frame clamping, resize/visibility changes, and cleanup. Test 1440, 820, 390, and 320 pixel widths without relying on hidden overflow.

# Landmines
Do not reintroduce dashboard chrome, session explorers, logs, routers, nodes, beams, connection lines, fake product state, or request-access controls. Keep pointer interaction optional: fragments require keyboard movement and Reset; CoCurrentFlow uses scroll as its primary input and bounded pointer displacement as a secondary input. Its ribbons must remain distinct at every progress value, and its finite easing must settle to exact deterministic geometry. Motion must stop for reduced-motion visitors and when the relevant canvas is hidden. ScrollVideo must not use autoplay, `play()`, or per-scroll React state. Preserve unused legacy components rather than rewriting them into the active page.

# Last updated
2026-09-18
