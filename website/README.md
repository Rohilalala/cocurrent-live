# Cocurrent website

A clean, scroll-led landing page for Cocurrent. One Three.js canvas carries the original four-lane animation through the opening, a shorter pinned story, and the closing section. The dotted paths, checkpoint rings, and orange convergence reproduce the earlier film; dots follow the rendered curves precisely.

For product context, implementation details, visual rules, and the next-builder guide, read [PRIYANSHU-HANDOFF.md](PRIYANSHU-HANDOFF.md).

## Run

```bash
npm install
npm run dev
```

## Verify

```bash
npm run lint
npm run build
npm run preview -- --host 127.0.0.1
node scripts/verify-three.mjs http://127.0.0.1:4173
```

The scene renders on input and pauses in hidden tabs. There is no video playback or continuous animation loop. Reduced-motion visitors and browsers without WebGL receive a static vector illustration. Copy and navigation remain accessible HTML.

The earlier `public/cocurrent-flow` media and `scripts/generate-film.mjs` are preserved as animation references; the site no longer loads the video.
