import { Alert02Icon, Folder01Icon, Refresh01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import type { ApiError } from "../api.js";
import { time } from "../format.js";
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
  heading = false,
}: {
  icon?: IconSvgElement;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  /** The whole page is this state: its title is the page's heading. */
  heading?: boolean;
}) {
  const Title = heading ? "h1" : "div";
  return (
    <div className="state">
      <span className="ic">
        <Icon icon={icon} size={20} />
      </span>
      <Title className="title">{title}</Title>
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

/** One line for a failed action in a form: the engine's reason first, then the error code. */
export function problem(error: ApiError): string {
  switch (error.reason) {
    case "CREDENTIAL_REFUSED":
      return `${error.message}.`;
    case "TOO_MANY_IN_FLIGHT":
      return "Too many large uploads at once. Try again in a moment.";
    case "COMPANY_STORAGE_FULL":
      return "Your company's storage is full, so this wasn't saved. A company admin sees it in Company settings; whoever runs the server can free space or raise the limit.";
    case "SERVER_STORAGE_FULL":
      return "The server's disk is nearly full, so this wasn't saved. Tell whoever runs the server.";
    case "SERVER_BUSY":
      return "The server is busy. Try again in a moment.";
    case "REVISION_CONFLICT":
      return "A newer revision was approved. Review again.";
    case "DIGEST_MISMATCH":
      return "This isn't the proposal you reviewed. Review it again.";
    case "NO_DESIGNATED_LEAD":
      return "This project has no approver, so nothing can be approved.";
    case "PROPOSAL_NOT_PENDING":
      return "This proposal was already decided.";
    case "NOT_APPROVABLE":
      return "This proposal has blocking problems and can't be approved.";
    case "ACCOUNT_CHANGED":
      return "This browser is now signed in as someone else, so this wasn't done.";
    case "COMMIT_NOT_ON_BRANCH":
      return "That commit isn't on the project's starting branch any more. Pick another.";
    case "ROOM_PINNED":
      return "This room already has its checks. Open a new room to start from another commit.";
    case "ROOM_CLOSED":
      return "This room is closed.";
    case "CHECKS_UNREACHABLE":
      return "The server's checks service isn't reachable. Try again in a moment; if it stays so, the person who runs the server starts it again.";
    case "NO_STARTING_COMMIT":
      return "This project's check is approved but has no starting commit now, so this wasn't done: the room would have no check. Try again in a moment; if it stays so, the person who runs the server looks at its checks file and starting repository.";
    case "CHECKS_NOT_CONFIGURED":
      return "No check is configured for this project.";
    case "CHECK_NOT_APPROVED":
      return "The configured check isn't approved.";
    case "DRAFT_CHANGED":
      return "This draft was changed elsewhere after you opened it (in another tab, or by your coding session), so this wasn't applied.";
  }
  if (error.code === "FORBIDDEN") {
    return /password/i.test(error.message)
      ? "The password is incorrect."
      : "Your role doesn't allow this.";
  }
  if (error.code === "RATE_LIMITED") return "Too many attempts. Wait 15 minutes, then try again.";
  if (error.code === "INVALID_INPUT" || error.code === "CONFLICT") {
    const detail = error.details.length > 0 ? ` ${error.details.slice(0, 3).join("; ")}` : "";
    return `${error.message}.${detail}`;
  }
  return explain(error).text;
}

export function ErrorState({
  error,
  onRetry,
  heading = false,
}: {
  error: ApiError;
  onRetry?: () => void;
  heading?: boolean;
}) {
  const { title, text, retry } = explain(error);
  return (
    <div role="alert">
      <Empty
        heading={heading}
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

/** A failed form action, said in one line under the form. */
export function FormError({ error }: { error: ApiError | null }) {
  if (error === null) return null;
  return (
    <p className="error-text" role="alert">
      {problem(error)}
    </p>
  );
}

/** Why a live page isn't current, in words that are true about whether it is still asking. */
export function staleness(at: number, unconfirmed: ApiError | undefined): string {
  const why =
    unconfirmed?.code === "OFFLINE"
      ? "You're offline, so this page can't ask the server until you're back online."
      : unconfirmed === undefined || unconfirmed.code === "UNANSWERED"
        ? "Waiting for the server to answer."
        : "The server can't be reached right now; this page asks again shortly.";
  return `Not up to date: last updated ${time(at)}. ${why}`;
}

/**
 * Whether a live page is up to date (CR-03). The region is always mounted, so a change is
 * announced once, politely; it says nothing while the page is current.
 */
export function Freshness({
  current,
  at,
  unconfirmed,
}: {
  current: boolean;
  at: number;
  unconfirmed: ApiError | undefined;
}) {
  return (
    <div role="status">
      {!current && <p className="notice quiet">{staleness(at, unconfirmed)}</p>}
    </div>
  );
}
