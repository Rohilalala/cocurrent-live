/*
 * Status marks drawn like the approved sample: a fill with a slightly darker outline. Green is a
 * pass or an approval, never "somebody is busy": beside a failing room that reads as passing.
 */

const DOTS = {
  ink: ["#4a4a4a", "#2f2f2f"],
  yellow: ["#f3d153", "#d3b033"],
  green: ["#9fdb52", "#72b52f"],
  red: ["#ef6f7f", "#d14e60"],
  grey: ["#dedede", "#a2a2a2"],
  blue: ["var(--info-mark)", "var(--info-text)"],
} as const;

export type DotColor = keyof typeof DOTS;

export function Dot({ color }: { color: DotColor }) {
  const [fill, edge] = DOTS[color];
  return (
    <svg className="glyph" viewBox="0 0 13 13" aria-hidden="true">
      <circle cx="6.5" cy="6.5" r="5.2" fill={fill} stroke={edge} strokeWidth="1.3" />
    </svg>
  );
}

export function Tri() {
  return (
    <svg className="glyph" viewBox="0 0 13 13" aria-hidden="true">
      <path
        d="M6.5 1.6 L11.8 10.9 H1.2 Z"
        fill="#f29a4c"
        stroke="#d97a2c"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Brand() {
  return (
    <div className="brand">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <circle cx="8.7" cy="12" r="5.3" />
        <circle cx="15.3" cy="12" r="5.3" />
      </svg>
      COCURRENT
    </div>
  );
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return (
    ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")).toUpperCase() ||
    "?"
  );
}
