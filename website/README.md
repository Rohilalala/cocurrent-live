# Cocurrent website

A short editorial product website for Cocurrent, shaped around bold typography, a continuous interactive opening environment, and focused visual interactions. It explains shared context and live verification without presenting a fictional dashboard or public product surface.

The cursor-reactive ambient field spans both the hero and the dark context-fragment playground. A scroll-driven co-current installation demonstrates two independent particle ribbons moving toward the same direction, followed by the cinematic scroll-video chapter and the first off-white chapter for pilot agents. The draggable fragments support pointer, touch, and arrow-key movement within their field.

## Run

```bash
npm install
npm run dev
```

The standalone cinematic chapter looks for this conventional local asset by default:

```bash
public/cocurrent-hero.mp4
```

To use another local file, provide a root-relative path at build time:

```bash
VITE_SCROLL_VIDEO_URL=/media/context-film.mp4 npm run build
```

Remote and protocol-relative URLs are ignored. When the asset is absent or invalid, the section renders a short abstract cinematic fallback with the same copy and pacing. No media is downloaded. `ScrollVideo` never autoplays or calls `play()`; after valid finite metadata loads, scroll position drives bounded `currentTime` seeks forward and backward. Reduced-motion visitors receive a static frame or the static abstract fallback without pinning.

## Verify

```bash
npm run lint
npm run build
npm run preview -- --host 127.0.0.1
git diff --check
```

Review the production preview at 1440×900, 820×900, 390×844, and 320×700. Exercise ambient pause/resume across the full opening, cursor displacement, pointer and keyboard fragment movement, Reset positions, section navigation, and Back to top. Confirm there is no horizontal overflow and that fragments return to bounded defaults after a responsive resize.

For `CoCurrentFlow`, inspect scroll states at 0%, 25%, 50%, 75%, and 100%, then reverse the scroll. Particles must travel left to right, the two ribbons must become synchronized while retaining a clear channel, and neutral pointer state must be deterministic. Pointer displacement stays secondary and bounded. Reduced motion renders a compact, static pair of synchronized ribbons without pinning.

Check the missing-video fallback first. With a valid local fixture, confirm that the section pins only while the video is available, reaches a near-final safe frame, releases into Agents, follows reverse scrolling, and never initiates playback. Check source changes, invalid metadata, rapid scroll while a seek is pending, document visibility, and responsive resizing.

Runtime reduced-motion changes render a stable ambient field and an immediately assembled fragment composition. The ambient canvas stops outside the viewport and while the document is hidden; the scroll video uses no continuous animation loop.

`AnimatedBeam`, `AnimatedList`, the former Three.js components, and the old film scripts remain in the repository as unused historical material. They are not part of the active page or its acceptance checks. Third-party provenance is recorded in `THIRD_PARTY_NOTICES.md`.
