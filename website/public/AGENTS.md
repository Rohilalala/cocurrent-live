# Purpose
Owns immutable browser assets for the marketing site. Large media must be web-optimized and include a poster fallback.

# Run / test
From `website/`: `npm run build`, then verify the production preview serves every referenced asset with HTTP 200.

# Debug
Use `ffprobe` to confirm H.264 video, yuv420p pixel format, frequent keyframes, and a duration reported by browsers.

# Landmines
Do not replace brand/source assets unrelated to the current page. Keep generated visuals free of text, logos, credentials, or customer source.

# Last updated
2026-09-17
