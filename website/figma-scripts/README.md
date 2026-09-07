# Figma build scripts — Concurrent website (5 pages)

These scripts build the complete Concurrent design **element-by-element** with the standard
Figma Plugin API. They are the exact steps Claude runs through the Figma MCP (`use_figma`),
packaged so the build can also be executed by hand today.

## Why scripts and not a finished file (yet)

Figma MCP on a **Starter** plan allows **20 tool calls per month per user** (shared across all
Starter teams). That quota was consumed on 7 Sep 2026 building the first design system in file
`ExWZYzWGzESzhOByUcllth`. Two ways to unblock:

1. **Upgrade the team to Professional** (Full seat → 200 MCP calls/day, 10/min). Then ask
   Claude: "run figma-scripts 00–08 in a new file" and it will execute them via MCP, upload the
   five background images with `upload_assets`, and verify with screenshots.
2. **Run them yourself now** in Figma via the community **Scripter** plugin
   (Plugins → Browse → "Scripter"): create a new Design file, paste one script at a time,
   press Run, in order 00 → 08. Then drop the background images onto the rectangles named
   `Nature Image` (Scripter cannot read local files).

## Order

| # | Script | Builds |
|---|--------|--------|
| 00 | `00-foundations.js` | Page + Sections (DESIGN SYSTEM, HOME, CONNECTION, WORKSPACE, ADVANTAGES, CONTACT), Brand/Dark/Light colour variables, text styles, effect styles |
| 01 | `01-atoms.js` | Icons, Logo (circular C + wordmark), Mode Switch (Light/Dark), Status Indicator, Close Button, Button (Primary/Secondary × Default/Hover/Pressed/Disabled), Navigation Item, Input |
| 02 | `02-navigation-and-cards.js` | Global Navigation (Default/Hover/Active), Context Pill, Glass Card, Human Card, AI Agent Card (Active/Idle/Waiting/Offline), Advantage Card |
| 03 | `03-workspace-parts.js` | Task Checkbox, Task Item (Incomplete/Complete/Needs Human), Progress Bar, Shared Context Item, Activity Notification, Workspace Participant, Workspace panel |
| 04 | `04-modal.js` | Authentication Modal (Login / Sign Up) |
| 05 | `05-page-home.js` | HOME (dark) — edge GridDistortion layer, hero, workspace preview, notifications |
| 06 | `06-page-connection.js` | CONNECTION (dark) — DecryptedText heading card, Shared Context anchor, nodes, dashed paths, pills, readout |
| 07 | `07-page-workspace-advantages-contact.js` | WORKSPACE, ADVANTAGES (WarpText hero), CONTACT (dark) |
| 08 | `08-light-mode-and-interactions.js` | Light-mode clones of all five pages, modal demo frames, prototype interactions (nav → pages, Login/Sign Up → modal, mode switch, agent/task selection) |

Backgrounds (copy into the `Nature Image` rectangle of each page):

| Page | File |
|------|------|
| HOME | `C:\Users\Moon\Downloads\page1.jpeg` (black-and-white hallway; also the GridDistortion imageSrc, effect covers the whole page) |
| CONNECTION | `C:\Users\Moon\Downloads\2nd page.jpg` |
| WORKSPACE | `C:\Users\Moon\Downloads\page3.jpg` (rotate 90° so the sky is on top) |
| ADVANTAGES | `C:\Users\Moon\Downloads\page4.jpg` |
| CONTACT | `C:\Users\Moon\Downloads\page5.jpg` |

Processed copies of these images live in `public/img/` (`connection.jpg`, `workspace.jpg`,
`advantages.jpg`, `contact.jpg`).

**Logo:** `01-atoms.js` builds `Logo/Concurrent` as a vector redraw of the supplied lockup
(`public/brand/concurrent-logo-source.jpeg`): outer Cream C, inner Orange C, Cream centre dot, bold
sentence-case wordmark. The source reads "Cocurrent"; the wordmark uses the brand name "Concurrent".

All scripts locate what they need by **layer name**, not node id, so they work in any file and in
any order after `00`.
