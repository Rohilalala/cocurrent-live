import { Alert02Icon, Folder01Icon, Refresh01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import type { ApiError } from "../api.js";
import { Icon, type IconSvgElement } from "./Icon.js";

export function Loading({ label = "Loading" }: { label?: string }) {
  return (
    <div className="skeleton" role="status" aria-live="polite">
      <span className="visually-hidden">{label}</span>
      <i />
      <i />
      <i />
    </div>
  );
}

export function Empty({
  icon = Folder01Icon,
  title,
  children,
  actions,
}: {
  icon?: IconSvgElement;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="state">
      <span className="ic">
        <Icon icon={icon} size={20} />
      </span>
      <div className="title">{title}</div>
      {children !== undefined && <div className="text">{children}</div>}
      {actions !== undefined && <div className="actions">{actions}</div>}
    </div>
  );
}

/** What to tell a person for each error code. Server messages are for logs, not for the UI. */
export function explain(error: ApiError): { title: string; text: string; retry: boolean } {
  switch (error.code) {
    case "NOT_FOUND":
      return {
        title: "Nothing here",
        text: "This page doesn't exist, or your account doesn't have access to it.",
        retry: false,
      };
    case "FORBIDDEN":
      return {
        title: "Not allowed",
        text: "Your role in this project doesn't allow this.",
        retry: false,
      };
    case "UNAUTHENTICATED":
      return {
        title: "Signed out",
        text: "Your session ended. Sign in again to continue.",
        retry: false,
      };
    case "RATE_LIMITED":
      return { title: "Too many attempts", text: "Wait a minute, then try again.", retry: true };
    case "INVALID_INPUT":
      return {
        title: "That didn't work",
        text: "The request wasn't accepted. Check what you entered.",
        retry: false,
      };
    default:
      return {
        title: "Couldn't load this",
        text: "The server couldn't be reached or failed. Try again.",
        retry: true,
      };
  }
}

export function ErrorState({ error, onRetry }: { error: ApiError; onRetry?: () => void }) {
  const { title, text, retry } = explain(error);
  return (
    <div role="alert">
      <Empty
        icon={Alert02Icon}
        title={title}
        actions={
          retry && onRetry !== undefined ? (
            <button className="btn-line caps" onClick={onRetry}>
              Try again <Icon icon={Refresh01Icon} size={14} />
            </button>
          ) : undefined
        }
      >
        {text}
      </Empty>
    </div>
  );
}
