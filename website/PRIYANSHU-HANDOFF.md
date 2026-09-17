# Cocurrent website handoff for Priyanshu

## What Cocurrent is

Cocurrent is a coordination and live-verification system for teams where several people use coding agents on the same software project at the same time. It helps those sessions share the same approved product context before work begins, then checks their combined saved source while they are still building.

The product addresses two moments where parallel agent work commonly fails:

1. **Before coding:** a developer or agent may start with incomplete requirements, an outdated contract, or a scope that overlaps another session. Cocurrent resolves the task against approved requirements and returns the context needed to start safely.
2. **During coding:** independently reasonable changes may conflict once combined. Cocurrent observes saved source, assembles a private candidate from current participant snapshots, runs approved checks, and returns findings before pull-request review.

Cocurrent does not replace Claude Code, Codex, or the developers using them. The native coding agents still reason and write code. Cocurrent supplies explicit approved records, tracks revisions and ownership, moves bounded source snapshots, and runs deterministic checks.

## Who it is for

- A project lead approves specifications, contracts, and verification profiles.
- Developers define tasks and work in their own native coding-agent sessions.
- Each worktree has a local companion that observes saved files without changing the developer's branch, index, or working tree.
- A shared service tracks approved context, sessions, snapshots, candidates, findings, and event history.
- A constrained runner assembles current snapshots privately and executes the approved checks.

## The core product loop

1. A lead imports product requirements and architecture into explicit, versioned records.
2. The lead reviews and approves a specific proposal and digest.
3. A developer defines a task. Cocurrent resolves it to approved requirement and contract IDs.
4. Cocurrent returns a context bundle containing the task, affected components, contracts, constraints, decisions, and required checks.
5. If context and scope are complete, the native coding session can start.
6. The local companion watches saved files and submits bounded snapshots relative to a pinned baseline.
7. The service selects the latest eligible snapshots and creates a deterministic integration candidate.
8. The runner assembles that candidate in private Git storage and runs the approved verification profile.
9. Findings return to the active sessions with exact revision, source, coverage, and freshness information.
10. Human review and Git merging remain separate decisions.

## Product promises the website may communicate

- People and coding agents can work in parallel with one approved direction.
- Shared context reaches work before implementation begins.
- Combined saved source is checked during implementation.
- Conflicts and stale evidence remain visible.
- Verification results are tied to exact inputs and revisions.
- Human leads retain approval and merge authority.

Avoid broader promises. Cocurrent does not autonomously understand every semantic conflict, monitor provider quotas, scrape private transcripts, pool credentials, auto-merge pull requests, or deploy code.

## Current website concept

The site is deliberately spare. It uses a warm paper opening, a black scroll-driven explanation, and a warm paper close. A single Three.js canvas remains fixed behind all three sections, so the visual idea feels continuous rather than like separate page effects.

The opening statement is:

> Parallel work. One shared direction.

The black section explains the product through four chapters:

1. **Parallel work — Move at the same time.** People and coding agents keep their own momentum without losing the team's direction.
2. **Shared context — Know what everyone knows.** Approved decisions, contracts, and intent travel with the work.
3. **Live verification — See the collision early.** Cocurrent checks combined saved source while the team is still building.
4. **One direction — Arrive aligned.** Results stay tied to the exact context and source that produced them.

The closing statement is:

> Move fast. Stay together.

## Three.js animation contract

The Three.js sequence reproduces the earlier film frame for frame in structure and timing:

- Four cream dotted lanes begin independently at y positions 150, 285, 435, and 570 in a 1280 × 720 design space.
- One lane has an orange traveler; the remaining travelers are cream.
- The paths bend through the exact two-cubic geometry defined in `flow-scene.js`.
- As scroll progress advances, the lanes converge at y = 360.
- A vertical checkpoint line and two rings appear at x = 936.
- The final orange line extends from the checkpoint to x = 1200.
- Every traveler samples the same vertex buffer used to render its path. Do not reintroduce a separate approximation; that previously caused visible dot drift.
- The animation is driven by scroll input. It does not run a permanent animation loop.
- Desktop uses cover-style framing to match the original film. Mobile uses contain-style framing so all paths and the checkpoint remain visible.
- Intro and outro use compact states of the same motif in the upper-right area.

Keep the animation low-density: black, bone, and orange only. No bloom, particle field, purple glow, dashboard cards, or ambient motion is needed.

## Visual system

- Paper: `#f1eee6`
- Ink/story background: `#090a09`
- Signal orange: `#ff5a36`
- Typeface: Archivo variable
- Layout: large editorial statements, wide margins, thin rules, sentence case
- Interaction: scrolling controls the narrative; pointer movement does not change the story animation
- Mobile: type and narrative reflow while the full four-line motif remains visible

## Accessibility and fallbacks

- All product copy is HTML; meaning never depends on WebGL.
- The canvas is decorative and hidden from assistive technology.
- Reduced-motion users receive a static SVG representation.
- WebGL initialization or context loss also reveals the SVG fallback.
- Focus states remain visible on navigation and contact links.
- There are no video nodes, video requests, audio, autoplay, or background API calls.

## Code map

- `src/App.jsx` — page copy and section order.
- `src/components/Experience.jsx` — one renderer lifecycle, section phase selection, scroll progress, WebGL failure handling, and reduced-motion behavior.
- `src/components/ScrollFilm.jsx` — pinned black section, chapter state, and progress indicator.
- `src/components/flow-scene.js` — Three.js geometry, materials, traveler placement, framing, drawing, and cleanup.
- `src/index.css` — typography, layout, responsive rules, story length, canvas/fallback presentation.
- `scripts/verify-three.mjs` — geometry and production-browser verification.
- `scripts/generate-film.mjs` and `public/cocurrent-flow.*` — preserved reference for the original animation; the live website does not load the video.

## Run locally

```bash
cd website
npm install
npm run dev
```

Production verification:

```bash
npm run lint
npm run build
npm run preview -- --host 127.0.0.1
node scripts/verify-three.mjs http://127.0.0.1:4173
```

The verifier checks the original four-lane cubic geometry, exact dot interpolation, desktop and mobile layouts, all four chapters, reverse scrolling, reduced motion, WebGL failure fallback, horizontal overflow, browser errors, and the absence of video nodes or requests.

## Current verified state

- The black section is `280svh` on desktop and `260svh` on mobile, substantially shorter than the first prototype.
- The production build passes.
- Browser verification passes on desktop and mobile.
- Forward and reverse scroll behavior passes.
- Initial and dynamically changed reduced-motion behavior passes.
- WebGL failure fallback passes.
- The site makes no video requests.

## Guidance for further work

Preserve these invariants when extending the site:

- Keep shared context and live verification equally visible; both define the product.
- Keep approval, source revision, and verification evidence distinct in copy.
- Do not imply automatic merging, deployment, hidden AI work, or guaranteed semantic correctness.
- Keep the current Three.js geometry tests when changing the scene.
- Add new sections as HTML over the existing canvas lifecycle rather than creating competing renderers.
- Prefer one deliberate visual change at a time and verify it at desktop and mobile widths.
- If the animation choreography changes intentionally, update this document, `README.md`, the SVG fallback, and `verify-three.mjs` together.

## Git handoff

The website work lives on branch `codex/scroll-video-site`, based on `origin/main`. Review and continue from that branch; do not copy files back into the older dirty primary checkout.
