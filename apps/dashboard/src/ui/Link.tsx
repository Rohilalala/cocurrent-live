import type { ReactNode } from "react";
import { navigate, pathOf, type Route } from "../router.js";

/** An in-app link: a real href (new tab, copy link) that navigates without a reload. */
export function Link({
  to,
  className,
  children,
  current,
  label,
}: {
  to: Route;
  className?: string;
  children: ReactNode;
  current?: boolean;
  /** For an icon-only link: its accessible name and tooltip. */
  label?: string;
}) {
  return (
    <a
      className={className}
      href={pathOf(to)}
      aria-label={label}
      title={label}
      aria-current={current === true ? "page" : undefined}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </a>
  );
}
