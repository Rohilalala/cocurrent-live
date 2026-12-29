import { CheckmarkBadge01Icon, File01Icon, TestTube01Icon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useState } from "react";
import { api, type ApiError } from "../api.js";
import { day, isolate, plural } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { BranchCommit, CheckFile, CheckState, CheckView } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { DecisionDialog } from "../ui/DecisionDialog.js";
import { Dot, type DotColor } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { Empty, ErrorState, Loading, problem } from "../ui/States.js";

const STATES: Record<CheckState, { word: string; dot: DotColor }> = {
  unreachable: { word: "Checks service not reachable", dot: "grey" },
  not_configured: { word: "No check configured", dot: "grey" },
  not_approved: { word: "Configured, not approved", dot: "yellow" },
  approved: { word: "Approved", dot: "green" },
  changed: { word: "Changed since it was approved", dot: "yellow" },
};

/** Why nothing can be checked, and who can change that. */
export function whyUnchecked(state: CheckState, approver: string | null): string {
  const who =
    approver === null
      ? "A company admin appoints an approver, who then approves it on the Checks page."
      : `The approver, ${isolate(approver)}, approves it on the Checks page.`;
  switch (state) {
    case "unreachable":
      return "The server's checks service isn't reachable, so nothing can be checked or confirmed now. The person who runs the server starts it again.";
    case "not_configured":
      return "No check is configured for this project. The person who runs the server adds one to its checks file.";
    case "not_approved":
      return `The configured check isn't approved yet. ${who}`;
    case "changed":
      return `The check changed since it was approved. ${who}`;
    case "approved":
      return "The baseline branch couldn't be read. The person who runs the server fixes its checks file or repository.";
  }
}

const NOTES = {
  mismatch: "This file no longer matches its recorded hash, so it isn't shown.",
  missing: "This isn't a file in the server's harness folder.",
  unreadable: "The server can't read this file.",
  credential: "Not shown: it holds what looks like a credential.",
  too_large: "Not shown: over the size a page shows (64 KiB a file, 512 KiB in all).",
  binary: "Not shown: it isn't text.",
} as const;

/** A check's failures in words; the general ones speak of proposals. */
function sayApproval(error: ApiError): string {
  switch (error.reason) {
    case "DIGEST_MISMATCH":
      return "This isn't the check you reviewed. Close this and review it again.";
    case "CHECKS_NOT_CONFIGURED":
      return "No check is configured for this project any more.";
    case "HARNESS_CHANGED":
    case "HARNESS_CREDENTIAL":
      return `It can't be approved: ${error.details.slice(1, 4).join("; ")}.`;
  }
  return problem(error);
}

const SIZES = ["bytes", "KB", "MB", "GB"];

/** A byte count in the largest unit that says it exactly, else in bytes. */
function size(n: number): string {
  let unit = 0;
  let value = n;
  while (unit < SIZES.length - 1 && value >= 1024 && Number.isInteger(value / 1024)) {
    value /= 1024;
    unit += 1;
  }
  return `${String(value)} ${SIZES[unit] ?? ""}`;
}

/**
 * The limits as sentences an approver can judge. A limit this does not know is given as it is
 * written, never left out; a restriction is only claimed when the profile states it.
 */
export function limitsInWords(limits: Readonly<Record<string, number | string>>): string {
  const rest = new Map(Object.entries(limits));
  const take = (key: string) => {
    const value = rest.get(key);
    rest.delete(key);
    return value;
  };
  const said: string[] = [];
  const amount = (key: string, words: (n: number) => string) => {
    const value = take(key);
    if (value !== undefined) said.push(words(Number(value)));
  };
  amount("timeoutMs", (ms) =>
    ms % 1000 === 0 ? plural(ms / 1000, "second") : `${String(ms)} milliseconds`,
  );
  amount("memoryBytes", (n) => `${size(n)} memory`);
  amount("cpus", (n) => plural(n, "processor"));
  amount("pids", (n) => plural(n, "process", "processes"));
  amount("tmpfsBytes", (n) => `${size(n)} scratch space`);
  amount("maxOutputBytes", (n) => `${size(n)} of output`);
  if (limits["network"] === "none") {
    take("network");
    said.push("no network");
  }
  const sealed = {
    readOnlyRootfs: "true",
    candidateMount: "read-only",
    trustedMount: "read-only",
    capDrop: "ALL",
    noNewPrivileges: "true",
    user: "1000:1000",
  };
  if (Object.entries(sealed).every(([key, value]) => limits[key] === value)) {
    for (const key of Object.keys(sealed)) take(key);
    said.push("everything else read-only, as an unprivileged user");
  }
  const platform = take("platform");
  if (platform !== undefined) {
    said.push(
      platform === "linux/arm64"
        ? "Linux on ARM"
        : platform === "linux/amd64"
          ? "Linux on x86-64"
          : String(platform),
    );
  }
  for (const [key, value] of rest) said.push(`${key} ${String(value)}`);
  return said.join("; ");
}

const bytes = (n: number | null) => (n === null ? "" : `${plural(n, "byte")}, `);

export function Checks({ projectId }: { projectId: string }) {
  const load = useApi<CheckView>(`/projects/${projectId}/checks`);
  const [approving, setApproving] = useState<CheckView | null>(null);
  return (
    <>
      <PageHead
        title="Checks"
        description="What a room's combined work is checked with, and who approved it."
      />
      <div className="page-body">
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && (
          <CheckDetail view={load.data} onApprove={() => setApproving(load.data)} />
        )}
      </div>
      {approving !== null && (
        <ApproveCheck
          projectId={projectId}
          view={approving}
          onClose={() => setApproving(null)}
          onDone={() => {
            setApproving(null);
            load.reload();
          }}
        />
      )}
    </>
  );
}

/** The files an approver cannot read here, said before they are asked for a password. */
function Unseen({
  files,
  approved = false,
  pad = "",
}: {
  files: readonly CheckFile[];
  approved?: boolean;
  pad?: string;
}) {
  const unseen = files.filter((f) => f.note === "binary" || f.note === "too_large");
  if (unseen.length === 0) return null;
  const them = unseen.length === 1 ? "it" : "them";
  return (
    <p className={`${pad}hint break`}>
      {plural(unseen.length, "file")} can't be shown here:{" "}
      <bdi>{unseen.map((f) => f.path).join(", ")}</bdi>.{" "}
      {approved
        ? `${unseen.length === 1 ? "It was" : "They were"} approved by name and hash.`
        : `You approve ${them} by name and hash.`}
    </p>
  );
}

export function CheckDetail({ view, onApprove }: { view: CheckView; onApprove: () => void }) {
  const { state, check, approval } = view;
  // Approved, but what is on the server's disk now is not what a run would accept.
  const stuck = state === "approved" && check !== null && check.problems.length > 0;
  const s = stuck ? { word: "Approved, but it can't run", dot: "yellow" as const } : STATES[state];
  const by =
    approval === null ? null : (
      <>
        <bdi>{approval.by ?? "A former member"}</bdi> on {day(approval.at)}
      </>
    );
  return (
    <>
      <section className="tray">
        <div className="lift">
          <div className="item">
            <div role="status">
              <div className="status">
                <Dot color={s.dot} />
                <span className="word">{s.word}</span>
              </div>
              <div className="item-sub">
                {stuck ? (
                  <>
                    Approved by {by}. Every run is refused until what is listed below is put right.
                  </>
                ) : state === "approved" ? (
                  <>Approved by {by}. Rooms opened from now on are checked with it.</>
                ) : view.youApprove && check !== null ? (
                  <>
                    {state === "changed" && "The check changed since it was approved. "}
                    {check.problems.length > 0
                      ? "It can't be approved until what is listed below is put right."
                      : `Read the check below, then approve it${state === "changed" ? " again" : ""}.`}
                    {state === "changed" && by !== null && <> The last approval was by {by}.</>}
                  </>
                ) : (
                  <>
                    {whyUnchecked(state, view.approver)}
                    {state === "changed" && by !== null && <> The last approval was by {by}.</>}
                  </>
                )}
              </div>
            </div>
          </div>
          {view.note !== null && <p className="pad-all hint break">{view.note}.</p>}
          {check !== null && (
            <Unseen files={check.files} approved={state === "approved"} pad="pad-all " />
          )}
          {view.canApprove && (
            <div className="card-foot end">
              <button className="btn-dark caps" type="button" onClick={onApprove}>
                Approve this check
              </button>
            </div>
          )}
        </div>
        {check !== null && check.waiting !== null && <p className="pad">{check.waiting}.</p>}
        {check !== null && check.problems.length > 0 && (
          <>
            <p className="pad">
              {state === "approved"
                ? "The server's files no longer match what was approved, so nothing can be checked until the person who runs the server restores them:"
                : "It can't be approved as it is:"}
            </p>
            <ul className="reasons">
              {check.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </>
        )}
      </section>

      {check === null ? (
        <div className="card">
          <Empty icon={TestTube01Icon} title="Nothing to show">
            {state === "unreachable"
              ? "What the check runs appears here when the checks service answers again."
              : "When the server is configured with a check for this project, what it runs appears here."}
          </Empty>
        </div>
      ) : (
        <>
          <SectionHead icon={CheckmarkBadge01Icon}>What it covers</SectionHead>
          <section className="card">
            <ul className="rows">
              {check.commands.flatMap((c) =>
                c.covers.map((a) => (
                  <li key={`${c.checkId} ${a.id}`} className="row static">
                    <span className="row-main">
                      <span className="row-title">
                        {a.title === null ? (
                          <>Not in the approved context</>
                        ) : (
                          <bdi>{a.requirements.join(", ") || a.title}</bdi>
                        )}
                      </span>
                      <span className="row-sub wrap">
                        {a.title !== null && (
                          <>
                            Accepted by <bdi>{a.title}</bdi>,{" "}
                          </>
                        )}
                        <span className="mono">{a.id}</span>
                      </span>
                    </span>
                  </li>
                )),
              )}
            </ul>
          </section>

          <SectionHead icon={TestTube01Icon}>How it runs</SectionHead>
          <section className="card">
            <dl className="facts">
              {check.commands.map((c) => (
                <Fact key={c.checkId} term={`Command (${c.checkId})`} value={c.command} />
              ))}
              <Fact term="Image" value={check.image} />
              <Fact term="Starting branch" value={check.baselineRef} />
              <dt>Limits</dt>
              <dd>{limitsInWords(check.limits)}</dd>
              <Fact term="Name" value={check.profileId} />
              <Fact term="Digest" value={check.digest} />
            </dl>
          </section>

          <SectionHead icon={File01Icon} aside={plural(check.files.length, "file")}>
            Harness files
          </SectionHead>
          {check.files.map((f) => (
            <section className="card" key={f.path}>
              <h3 className="card-head mono">
                <bdi className="break">{f.path}</bdi>
              </h3>
              <p className="pad-all hint break">
                {bytes(f.size)}sha256 <span className="mono">{f.sha256}</span>
              </p>
              {f.text === null ? (
                <p className="empty-row">{NOTES[f.note ?? "binary"]}</p>
              ) : (
                // Scrolls on its own, so the keyboard must be able to reach it.
                <pre
                  className="doc"
                  role="region"
                  tabIndex={0}
                  aria-label={`Contents of ${isolate(f.path)}`}
                >
                  {f.text}
                </pre>
              )}
            </section>
          ))}
        </>
      )}
    </>
  );
}

function Fact({ term, value }: { term: string; value: string }) {
  return (
    <>
      <dt>{term}</dt>
      <dd className="mono wrap">
        <bdi>{value}</bdi>
      </dd>
    </>
  );
}

function ApproveCheck({
  projectId,
  view,
  onClose,
  onDone,
}: {
  projectId: string;
  view: CheckView;
  onClose: () => void;
  onDone: () => void;
}) {
  const approve = useAction(
    useCallback(
      (body: Record<string, unknown>) =>
        api(`/projects/${projectId}/checks/approve`, { method: "POST", body }),
      [projectId],
    ),
  );
  const digest = view.check?.digest ?? "";
  return (
    <DecisionDialog
      title="Approve this check"
      hint={`Rooms are then checked by running these files on people's combined work. Your approval covers exactly this version (digest ${digest.slice(0, 12)}).`}
      confirm="Approve"
      busy={approve.busy}
      error={approve.error}
      say={sayApproval}
      onClose={onClose}
      onConfirm={async (password) => {
        if ((await approve.run({ expectedDigest: digest, password })) !== undefined) onDone();
      }}
    >
      <Unseen files={view.check?.files ?? []} />
    </DecisionDialog>
  );
}

/**
 * The one choice left when a room is given its check: the commit it starts from. `onChange` gets
 * the commit shown as chosen, or undefined when the room would not be checked.
 */
export function StartingCommit({
  projectId,
  chosen,
  onChange,
  autoFocus = false,
}: {
  projectId: string;
  chosen: string | undefined;
  onChange: (commit: string) => void;
  /** Where the choice is the dialog's only field: it arrives after the dialog opened. */
  autoFocus?: boolean;
}) {
  const check = useApi<CheckView>(`/projects/${projectId}/checks`);
  const commits = useApi<{ commits: BranchCommit[] }>(`/projects/${projectId}/checks/commits`);
  // What is shown as chosen is what gets sent, even if the branch moves while the dialog is open.
  const newest =
    check.state === "ready" && check.data.state === "approved" && commits.state === "ready"
      ? commits.data.commits[0]?.commit
      : undefined;
  useEffect(() => {
    if (chosen === undefined && newest !== undefined) onChange(newest);
  }, [chosen, newest, onChange]);
  if (check.state === "error" || commits.state === "error") {
    return (
      <p className="hint" role="alert">
        Couldn't read what the room would be checked with. It takes the newest commit if the check
        is approved.
      </p>
    );
  }
  if (check.state !== "ready" || commits.state !== "ready")
    return <Loading label="Loading checks" />;
  const list = commits.data.commits;
  // An approved check with no commit to start from: the server opens no room without it.
  if (check.data.approval !== null && list.length === 0) {
    return (
      <p className="hint" role="alert">
        This project's check is approved but has no starting commit now, so a room can't be given its
        check. The person who runs the server looks at its checks file and starting repository.
      </p>
    );
  }
  if (check.data.state !== "approved" || list.length === 0) {
    return (
      <p className="hint">
        No checks: {whyUnchecked(check.data.state, check.data.approver)} A room without them can be
        set up later.
      </p>
    );
  }
  return (
    <div className="field">
      <label htmlFor="start-commit">Check the work against commit</label>
      <select
        id="start-commit"
        className="input"
        autoFocus={autoFocus}
        value={chosen ?? list[0]?.commit}
        onChange={(e) => onChange(e.target.value)}
      >
        {list.map((c) => (
          <option key={c.commit} value={c.commit}>
            {c.commit.slice(0, 8)} {isolate(c.subject)}
            {c.at === null ? "" : ` (${day(c.at)})`}
          </option>
        ))}
      </select>
    </div>
  );
}
