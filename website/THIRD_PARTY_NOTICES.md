# Adapted UI components

## Typeface

Bricolage Grotesque is self-hosted at `public/fonts/BricolageGrotesque-Variable.ttf` from the official Google Fonts repository: https://github.com/google/fonts/tree/main/ofl/bricolagegrotesque . Copyright 2022 The Bricolage Grotesque Project Authors. The SIL Open Font License 1.1 is retained in `public/fonts/OFL.txt`.

## Active ambient environment

`src/ui/AmbientField.jsx` adapts the circle drawing, particle properties, and pointer easing from Magic UI's MIT-licensed Particles, by Dillion Verma:

- 21st.dev listing: https://21st.dev/@dillionverma/components/particles
- Upstream: https://github.com/magicuidesign/magicui/blob/main/apps/www/registry/magicui/particles.tsx
- Source blob: `73e9b24af476b2956d875540856c8177a4f23bfb`

The structured folded particle field is original geometry. Other adaptations include ref-based pointer handling, local displacement and wave response, proximity brightness, depth parallax, bounded pixel density, frame throttling, explicit pause/reduced-motion controls, and visibility suspension. Video is handled separately by Cocurrent's scroll-driven component. The MIT notice below applies to the reused source.

## Active co-current flow

`src/ui/CoCurrentFlow.jsx` adapts the same Magic UI Particles circle-rendering and pointer-easing primitives cited above. Its deterministic dual-current geometry, continuous time-based advection, scroll-velocity damping, scroll-position synchronization, sampled wave fields, tangent trails, protected channel, shared-scheduler lifecycle, and responsive static mode are original Cocurrent work. The MIT notice below applies to the reused primitives.

The following 21st.dev Bundui pages were inspected as visual references only. Their locked source was not accessed or copied, and no license claim is made for them:

- Fluid Particles Background: https://21st.dev/@bundui/components/fluid-particles-background
- Floating Paths: https://21st.dev/@bundui/components/floating-paths

## Historical components (unused by the current page)

`src/ui/AnimatedBeam.jsx` and `src/ui/AnimatedList.jsx` adapt Magic UI components by Dillion Verma, discovered through their 21st.dev listings:

- Animated Beam: https://21st.dev/@dillionverma/components/animated-beam
- Animated List: https://21st.dev/@dillionverma/components/animated-list

Source was obtained from the public upstream repository, not the gated 21st registry. Both listings identify the upstream and MIT license.

- https://github.com/magicuidesign/magicui/blob/main/apps/www/registry/magicui/animated-beam.tsx — source blob `3b2e9cb5363398f63a529ae5c2d8a2c1ecf4a55f`
- https://github.com/magicuidesign/magicui/blob/main/apps/www/registry/magicui/animated-list.tsx — source blob `56028f0446caa9d320e63b5b4c7ed0ceea5a1093`
- License blob `30efc351ba9c469535dc012930ba6ee30c23f957` from upstream `LICENSE.md`.

Changes: JavaScript and plain CSS adaptation; controlled activity/pause and reduced-motion support; endpoint resize observation and vertical routing; event-state-controlled list arrivals with restrained translation instead of scaling. Uses the existing `motion/react` dependency.

## MIT License

Copyright (c) Magic UI

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
