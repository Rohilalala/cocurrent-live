import { CommandIcon } from "@hugeicons/core-free-icons";
import { useEffect, type ReactNode } from "react";
import { Icon } from "../ui/Icon.js";
import { openPalette } from "./CommandPalette.js";

export function useTitle(title: string): void {
  useEffect(() => {
    document.title = `${title} | Cocurrent`;
  }, [title]);
}

export function PageHead({
  title,
  description,
  crumb,
  actions,
}: {
  title: string;
  description?: ReactNode;
  crumb?: ReactNode;
  actions?: ReactNode;
}) {
  useTitle(title);
  return (
    <header className="page-head">
      <div>
        {crumb !== undefined && <div className="crumb">{crumb}</div>}
        <h1>{title}</h1>
        {description !== undefined && <p>{description}</p>}
      </div>
      <div className="page-actions">
        <button className="cmdk" onClick={openPalette} aria-keyshortcuts="Meta+K Control+K">
          <Icon icon={CommandIcon} size={15} />
          cmd+k
        </button>
        {actions}
      </div>
    </header>
  );
}
