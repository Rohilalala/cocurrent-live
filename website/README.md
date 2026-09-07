# Concurrent — website

Marketing site for **Concurrent**, a multiplayer workspace where people and AI agents work in parallel while a shared context keeps everyone aligned.

Built with Vite + React 19. No UI framework; hand-written CSS with the fixed Concurrent palette
(Deep Black `#0B0D0C`, Surface Black `#141716`, Elevated `#1C1F1D`, Orange `#FF633F`, Cream `#F2EFE8`).

## Run

```bash
npm install
npm run dev       # http://localhost:5173  (hot reload)
npm run build     # production build into dist/
npm run preview   # serve the build on http://localhost:4173
```

## Pages (one scrolling site, five full-screen pages, no visible numbering)

| Section id | Story | Notes |
|------------|-------|-------|
| `#home` | Independent work. One shared direction. | Clean cinematic hero over the supplied black-and-white hallway (`page1.jpeg` → `public/img/hallway.jpg`), which is the imageSrc of React Bits **GridDistortion** covering the whole viewport |
| `#connection` | Multiple agents. One shared context. | Background `2nd page.jpg`; heading decrypts **with the page's scroll progress** (`ScrollDecryptedText`, a scroll controller around the DecryptedText look); Shared Context anchor, Claude / Codex / OpenCode and human nodes, dashed paths that highlight on click, clickable context pills, readout |
| `#workspace` | Where the work happens. | Background `page3.jpg`; the actual product — participants, tasks with checkboxes and progress, shared context, activity notifications, Live; everything clickable |
| `#advantages` | Your company stops. The work doesn't. | Background `page4.jpg`; React Bits **WarpText** hero (Cream dark / Deep Black light); three explanatory sections, no CTA strip |
| `#contact` | Let's build together. | Background `page5.jpg`; large statement whose last word rolls vertically (`RollingWord`: together · aligned · connected · in sync · parallel · collectively), invitation copy in React Bits **ScrambledText**, contact CTA, footer |

Global: floating glass navigation (Home · Login / Sign Up · Contact Us · mode switch), the sliding
sun/moon **mode switch** (light = daylight, dark = nighttime), the **Login / Sign Up** modal that opens
over the current page, and quiet page dots on the right edge.

## Structure

```
src/
  App.jsx                 theme state, nav, modal, page order, page dots
  index.css               tokens, light/dark, components, responsive rules
  components/
    ui.jsx                Logo, ModeSwitch, Button, Dot, Pill, Human, Agent, Advantage, Checkbox, TaskRow, Progress, Notification, Field
    Workspace.jsx         the interactive workspace (compact on Home, full on Workspace)
    Nav.jsx               floating navigation
    AuthModal.jsx         Login / Sign Up variants
    Icons.jsx             stroked icon set
    GridDistortion/       https://reactbits.dev/r/GridDistortion-JS-CSS.json (dep: three)
    WarpText/             https://reactbits.dev/r/WarpText-JS-CSS.json (dep: ogl)
    DecryptedText/        https://reactbits.dev/r/DecryptedText-JS-CSS.json (dep: motion)
    ScrambledText/        https://reactbits.dev/r/ScrambledText-JS-CSS.json (dep: gsap) — one integration tweak: SplitText type 'words,chars' so lines wrap at word boundaries
    ScrollDecryptedText.jsx  scroll-progress controller for the Page 2 heading (rAF + refs, no per-frame React state)
    RollingWord.jsx       vertical word roller for the Page 5 statement (CSS transform transition, pauses when hidden)
  pages/                  Home, Connection, WorkspacePage, Advantages, Contact
public/img/               processed page backgrounds (hallway, connection, workspace, advantages, contact)
figma-scripts/            complete Figma build as Plugin API scripts (see its README)
scripts/shoot.mjs         QA screenshots: every page × theme × viewport (needs a running server)
```

## Preview hooks (for screenshots and QA)

- `?theme=light` or `?theme=dark` forces a theme (otherwise saved preference, then OS preference).
- `?only=home|connection|workspace|advantages|contact` renders a single page.
- `?auth=login` or `?auth=signup` opens the modal on load.

## Performance

- The React Bits effects (GridDistortion, DecryptedText, WarpText, ScrambledText) are always on.
  Animation state lives in refs and rAF loops (no per-frame React state); loops idle when the tab is
  hidden and WarpText pauses itself off-screen.
- **Reduced effects** (`?lite=1` / `?lite=0`, remembered in localStorage, footer toggle "Effects",
  on by default for `prefers-reduced-motion`) only drops backdrop blur, ambient float/spin motion and
  the decorative glow. It never removes the effects above.
- `node scripts/verify.mjs` checks at runtime that GridDistortion has a live WebGL canvas, the Page 2
  heading reveals with scroll and reverses, WarpText and ScrambledText are mounted, and the QA rules
  (no workspace on Home, no timezone words, no numbered labels, exactly five pages) hold.
- Backdrop blur is limited to six top-level surfaces (nav, hero card, workspace, advantage cards,
  readout, modal); nested cards, pills and notifications use opaque-ish fills instead.

## Logo

The supplied lockup (`public/brand/concurrent-logo-source.jpeg`) is redrawn as a vector in
`src/components/ui.jsx` and `public/brand/concurrent-logo-mark.svg` so it renders crisply on light and
dark backgrounds: outer cream C, inner orange C, cream centre dot, bold sentence-case wordmark.
Note: the source image reads "Cocurrent"; the site uses the brand name "Concurrent".
