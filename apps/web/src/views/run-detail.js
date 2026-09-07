/**
 * Verification evidence detail.
 *
 * A zero exit code alone does not establish current verification. This view
 * always shows, alongside any result: the exact candidate and attempt identity,
 * the trusted check-profile and executed image identity, the participating and
 * excluded sessions, coverage, and whether the evidence is current or has been
 * superseded. Anything absent is rendered as absent, never as a pass.
 */
import { h } from "../lib/dom.js";
import { authorityOf, candidatePill, defList, notice } from "../components.js";

const AUTHORITY_NOTE = {
  authoritative: "This status was produced by an executed check profile.",
  "pre-execution": "No check has executed for this candidate yet.",
  "non-authoritative": "This status does not establish a verification result.",
  "coverage-limited": "Coverage was limited, so this result does not cover every mapped criterion.",
};

/** @param {HTMLElement} body @param {any} run */
export function renderRunDetail(body, run) {
  const authority = authorityOf(run.status);

  body.append(
    h("section", { class: "drawer__section" }, [
      h("div", { style: "display:flex;align-items:center;gap:8px;margin-bottom:12px" }, [
        candidatePill(run.status),
        run.current
          ? null
          : h("span", { class: "pill pill--stale" }, [
              h("span", { class: "pill__dot" }),
              h("span", { text: "Not current" }),
            ]),
      ]),
      h("p", { class: "card__sub", style: "margin:0", text: AUTHORITY_NOTE[authority] }),
    ]),
  );

  if (!run.current) {
    body.append(
      notice({
        reason: "This evidence is historical.",
        detail: run.supersededBy
          ? `A newer candidate (${run.supersededBy}) exists for this task. This result does not describe the current source.`
          : "A newer candidate exists for this task. This result does not describe the current source.",
      }),
    );
  }

  if (run.status === "setup_required") {
    body.append(
      h("section", { class: "drawer__section" }, [
        h("h3", { text: "Setup required" }),
        h("p", {
          class: "card__sub",
          style: "margin:0 0 8px",
          text: "Verification cannot run until these are resolved.",
        }),
        h(
          "ul",
          { style: "margin:0;padding-left:18px" },
          (run.setupMissing ?? []).map((m) => h("li", { text: m })),
        ),
      ]),
    );
  }

  body.append(
    h("section", { class: "drawer__section" }, [
      h("h3", { text: "Exact identity" }),
      defList([
        ["Candidate digest", run.candidateDigest, true],
        ["Attempt", `${run.attemptId} (#${run.attemptOrdinal})`, true],
        ["Epoch", run.epochId, true],
        ["Approved spec revision", String(run.specRevision)],
        ["Check profile digest", run.checkProfileDigest, true],
        ["Executed image digest", run.executedImageDigest, true],
        ["Snapshot hashes", (run.snapshotHashes ?? []).join(", ") || null, true],
      ]),
      run.executedImageDigest
        ? null
        : h("p", {
            class: "card__sub",
            style: "margin:8px 0 0",
            text: "No image digest is recorded, so no trusted container executed for this candidate.",
          }),
    ]),
  );

  const checks = run.checks ?? [];
  body.append(
    h("section", { class: "drawer__section" }, [
      h("h3", { text: "Checks" }),
      checks.length === 0
        ? h("p", {
            class: "card__sub",
            style: "margin:0",
            text: "No check has produced a result for this candidate.",
          })
        : h(
            "div",
            { class: "card__rows" },
            checks.map((c) =>
              h("div", { class: "row" }, [
                h("span", { class: "row__k mono", text: c.checkId }),
                h("span", { class: "row__v", text: `${c.result} · exit ${c.exitCode ?? "—"}` }),
              ]),
            ),
          ),
    ]),
  );

  body.append(
    h("section", { class: "drawer__section" }, [
      h("h3", { text: "Participation" }),
      defList([
        ["Included sessions", (run.includedSessions ?? []).join(", ") || "none", true],
        ["Excluded sessions", (run.excludedSessions ?? []).join(", ") || "none", true],
      ]),
      (run.excludedSessions ?? []).length > 0
        ? h("p", {
            class: "card__sub",
            style: "margin:8px 0 0",
            text: "An excluded participant lowers the authority of this result: their saved source was not part of the candidate.",
          })
        : null,
    ]),
  );

  const cov = run.coverage;
  body.append(
    h("section", { class: "drawer__section" }, [
      h("h3", { text: "Coverage" }),
      cov
        ? h("div", {}, [
            defList([
              ["Authority", cov.authority],
              ["Reason", cov.authorityReason],
              ["Scope", cov.scope],
              ["Covered", (cov.covered ?? []).join(", ") || "none", true],
              [
                "Observed passed",
                (cov.observedPassedAcceptanceIds ?? []).join(", ") || "none",
                true,
              ],
              ["Uncovered", (cov.uncovered ?? []).join(", ") || "none", true],
              ["Unmapped", (cov.unmapped ?? []).join(", ") || "none", true],
            ]),
            h("p", {
              class: "card__sub",
              style: "margin:8px 0 0",
              text: "Uncovered and unmapped criteria remain open regardless of the status above. Human acceptance is a separate act.",
            }),
          ])
        : h("p", {
            class: "card__sub",
            style: "margin:0",
            text: "No coverage was computed for this candidate.",
          }),
    ]),
  );
}
