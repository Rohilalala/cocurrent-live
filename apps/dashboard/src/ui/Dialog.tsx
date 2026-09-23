import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, type ReactNode } from "react";
import { Icon } from "./Icon.js";

/** A modal on the native <dialog>: focus is trapped and Escape closes it, with no library. */
export function Dialog({
  open,
  title,
  onClose,
  children,
  wide = false,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d === null) return;
    if (open && !d.open) {
      d.showModal();
      // Start where the person types, not on the close button.
      d.querySelector<HTMLElement>(
        ".modal-body input:not([disabled]), .modal-body textarea, .modal-body select",
      )?.focus();
    }
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={`modal${wide ? " wide" : ""}`}
      aria-label={title}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
    >
      {open && (
        <>
          <header className="modal-head">
            <h2>{title}</h2>
            <button className="btn-icon" type="button" aria-label="Close" onClick={onClose}>
              <Icon icon={Cancel01Icon} size={16} />
            </button>
          </header>
          <div className="modal-body">{children}</div>
        </>
      )}
    </dialog>
  );
}
