import { ArrowLeft01Icon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../api.js";
import { time } from "../format.js";
import { useMe } from "../session.js";
import { useTitle } from "../shell/Header.js";
import { useAction } from "../useApi.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Brand } from "../ui/Marks.js";
import { problem } from "../ui/States.js";

export interface PairingPreview {
  readonly userCode: string;
  readonly deviceName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly organizationName: string;
  readonly state: "pending" | "approved" | "claimed" | "expired";
  readonly expiresAt: string;
}

/**
 * What to do about a refusal. Nothing here says more about a code than the server did: an unknown
 * code, an expired one and a project the person isn't in are one answer.
 */
export function pairingProblem(error: ApiError, step: "preview" | "approve"): string {
  if (error.code === "NOT_FOUND")
    return "No pairing you can approve has that code. Compare it with your terminal. A code lasts 10 minutes: if yours is older, run the pair command again.";
  if (error.code === "RATE_LIMITED")
    return "Too many tries: 10 in 5 minutes, and checking and approving both count. Wait 5 minutes, then try again.";
  if (error.code === "CONFLICT")
    return "This code has expired or was already approved. If your terminal is still waiting, stop it and run the pair command again. If you didn't expect this, revoke the device from the project's Devices page.";
  if (error.code === "NETWORK")
    return step === "preview"
      ? "The server couldn't be reached, so nothing was checked. Check your connection and try again."
      : "The server couldn't be reached, so the approval isn't confirmed. Look at your terminal: if it is still waiting, try again.";
  return problem(error);
}

/** A code that can no longer be approved, in the server's words for its state. */
const SPENT: Record<Exclude<PairingPreview["state"], "pending">, string> = {
  approved:
    "This code was already approved. If your terminal is still waiting, give it a few seconds.",
  claimed: "This code was already used. A code pairs one device, once.",
  expired: "This code has expired. Run the pair command again for a new one.",
};

/**
 * Approve a device that asked to pair (`cocurrent-pilot pair` prints the address). Approving lets
 * the device act as this person, so the code is only ever what they type: the page reads nothing
 * from the address, and a link from someone else cannot put their code in front of anyone.
 */
export function PairDevice() {
  const me = useMe();
  useTitle("Pair a device");
  const [code, setCode] = useState("");
  // The preview belongs to the code as typed when it was asked for: any change hides it.
  const [found, setFound] = useState<{ typed: string; preview: PairingPreview } | null>(null);
  const [done, setDone] = useState<PairingPreview | null>(null);
  // Which step last asked the server, so only its refusal shows, and only until the code changes.
  const [asked, setAsked] = useState<"preview" | "approve" | null>(null);
  const lookup = useAction(
    useCallback(
      (userCode: string) =>
        api<PairingPreview>("/device-pairings/preview", { method: "POST", body: { userCode } }),
      [],
    ),
  );
  const approve = useAction(
    useCallback(
      (userCode: string) =>
        api("/device-pairings/approve", { method: "POST", body: { userCode } }).then(() => true),
      [],
    ),
  );
  // Set before the first await, so a second click that beats the disabled button does nothing.
  const approving = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const preview = found !== null && found.typed === code ? found.preview : null;
  // What appeared is read out, and the keyboard is on it, not on Approve. `done` is the same object
  // as the preview, so the two are watched apart.
  useEffect(() => {
    if (preview !== null || done !== null) heading.current?.focus();
  }, [preview, done]);

  // Said next to the control that was refused: under the code, or under Approve.
  const error =
    asked === "preview" && lookup.error !== null ? pairingProblem(lookup.error, asked) : null;
  const unapproved =
    asked === "approve" && approve.error !== null ? pairingProblem(approve.error, asked) : null;

  const change = (next: string) => {
    setCode(next);
    setFound(null);
    setAsked(null);
  };
  const check = async (e: FormEvent) => {
    e.preventDefault();
    setFound(null);
    setAsked("preview");
    const typed = code;
    const answer = await lookup.run(typed.trim());
    if (answer !== undefined) setFound({ typed, preview: answer });
  };
  const allow = async (target: PairingPreview) => {
    if (approving.current) return;
    approving.current = true;
    setAsked("approve");
    const ok = await approve.run(target.userCode);
    approving.current = false;
    if (ok === true) setDone(target);
  };

  return (
    <main className="centered">
      <div className="narrow wide">
        <div className="pick-top">
          <Brand />
          <Link className="btn-line caps" to={{ name: "pick" }}>
            <Icon icon={ArrowLeft01Icon} size={14} /> Your projects
          </Link>
        </div>
        <h1 className="lead-title">Pair a device</h1>
        <p className="lead-text">
          Signed in as {me.user.displayName} (<span className="mono">{me.user.username}</span>).
        </p>
        {done === null ? (
          <>
            <form className="card form" onSubmit={check}>
              <p className="hint" id="pair-hint">
                Run <span className="mono">cocurrent-pilot pair</span> on your computer and type the
                code it prints. Only use a code your own terminal is showing you: never one someone
                sent you.
              </p>
              <div className="field">
                <label htmlFor="pair-code">Code from your terminal</label>
                <input
                  id="pair-code"
                  className="input mono"
                  required
                  autoFocus
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  maxLength={32}
                  placeholder="XXXX-XXXX"
                  readOnly={approve.busy}
                  aria-invalid={error !== null || undefined}
                  aria-describedby={error !== null ? "pair-problem pair-hint" : "pair-hint"}
                  value={code}
                  onChange={(e) => change(e.target.value)}
                />
              </div>
              {error !== null && (
                <p id="pair-problem" className="error-text" role="alert">
                  {error}
                </p>
              )}
              <button className="btn-dark caps" type="submit" disabled={lookup.busy}>
                {lookup.busy ? "Checking" : "Check code"}
              </button>
            </form>
            {preview !== null && (
              <section className="card form pair-preview" aria-labelledby="pair-preview-title">
                <h2
                  id="pair-preview-title"
                  ref={heading}
                  tabIndex={-1}
                  aria-describedby="pair-state"
                >
                  {preview.state === "pending" ? "Is this your device?" : "Nothing to approve"}
                </h2>
                <dl className="facts">
                  <dt>Name it gave itself</dt>
                  <dd>{preview.deviceName}</dd>
                  <dt>Project</dt>
                  <dd>{preview.projectName}</dd>
                  <dt>Company</dt>
                  <dd>{preview.organizationName}</dd>
                  <dt>Code</dt>
                  <dd className="mono">{preview.userCode}</dd>
                  <dt>Code expires</dt>
                  <dd>{time(Date.parse(preview.expiresAt))}</dd>
                </dl>
                {preview.state === "pending" ? (
                  <>
                    <p id="pair-state" className="notice quiet">
                      Approving lets this device act as you in {preview.projectName} until it is
                      revoked. Whoever asked for the code typed the name above, so it proves
                      nothing. Approve only if your own computer is showing this code now.
                    </p>
                    {unapproved !== null && (
                      <p id="approve-problem" className="error-text" role="alert">
                        {unapproved}
                      </p>
                    )}
                    <button
                      className="btn-dark caps"
                      aria-describedby={unapproved !== null ? "approve-problem" : undefined}
                      type="button"
                      disabled={approve.busy}
                      onClick={() => void allow(preview)}
                    >
                      {approve.busy ? "Approving" : "Approve this device"}
                    </button>
                  </>
                ) : (
                  <p id="pair-state" className="notice quiet">
                    {SPENT[preview.state]}
                  </p>
                )}
              </section>
            )}
          </>
        ) : (
          <section className="card form pair-done">
            <h2 ref={heading} tabIndex={-1} aria-describedby="pair-next">
              Approved. Return to your terminal.
            </h2>
            <p id="pair-next" className="hint">
              The waiting pair command finishes on its own. {done.deviceName} can now act as you in{" "}
              {done.projectName}; it shows under Devices once the terminal has finished.
            </p>
            <div className="pick-links">
              <Link className="btn-line caps" to={{ name: "devices", projectId: done.projectId }}>
                Devices in {done.projectName}
              </Link>
              <button
                className="btn-line caps"
                type="button"
                onClick={() => {
                  setDone(null);
                  change("");
                }}
              >
                Pair another
              </button>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
