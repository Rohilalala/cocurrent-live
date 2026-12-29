import { useState, type FormEvent, type ReactNode } from "react";
import type { ApiError } from "../api.js";
import { Dialog } from "./Dialog.js";
import { problem } from "./States.js";

/**
 * An approver's decision, confirmed with their password (specification revisions and the project's
 * check). The password leaves the field once it has been sent.
 */
export function DecisionDialog({
  title,
  hint,
  confirm,
  busy,
  error,
  say = problem,
  onClose,
  onConfirm,
  children,
}: {
  title: string;
  hint: ReactNode;
  confirm: string;
  busy: boolean;
  error: ApiError | null;
  /** A failure in words, when the page knows better ones than the general ones. */
  say?: (error: ApiError) => string;
  onClose: () => void;
  onConfirm: (password: string) => Promise<void>;
  children?: ReactNode;
}) {
  const [password, setPassword] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await onConfirm(password);
    setPassword("");
  };
  const wrongPassword = error?.code === "FORBIDDEN" && /password/i.test(error.message);
  return (
    <Dialog open title={title} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">{hint}</p>
        {children}
        <div className="field">
          <label htmlFor="decide-password">Your password</label>
          <input
            id="decide-password"
            className="input"
            type="password"
            autoComplete="current-password"
            required
            autoFocus
            aria-invalid={wrongPassword || undefined}
            aria-describedby={wrongPassword ? "decide-problem" : undefined}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {error !== null && (
          <p id="decide-problem" className="error-text" role="alert">
            {say(error)}
          </p>
        )}
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={busy}>
            {confirm}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
