import type { ReactNode } from "react";
import { Icon, type IconSvgElement } from "./Icon.js";

export function SectionHead({
  icon,
  children,
  aside,
}: {
  icon: IconSvgElement;
  children: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <h2 className="section-head caps">
      <span className="ic">
        <Icon icon={icon} size={16} />
      </span>
      {children}
      <span className="rule" />
      {aside !== undefined && <span className="aside">{aside}</span>}
    </h2>
  );
}
