import { Clock01Icon, Settings02Icon } from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api, type ApiError } from "../api.js";
import { day } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type {
  ContributorRole,
  ProjectSettings as Rules,
  SettingsChange,
  SettingsView,
} from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { SectionHead } from "../ui/Section.js";
import { ErrorState, Loading, problem } from "../ui/States.js";

/** The editable leaves of project settings, with the words the page uses for each. */
const FIELDS = [
  { path: ["rooms", "create"], label: "Who may open a room", kind: "roles" },
  { path: ["rooms", "close"], label: "Who may close a room", kind: "roles" },
  { path: ["rooms", "join"], label: "Whose sessions may join a room", kind: "roles" },
  {
    path: ["rooms", "sessionsMayCreate"],
    label: "Native sessions may open rooms for people allowed to",
    kind: "flag",
  },
  { path: ["sharing", "roles"], label: "Who may share notes with teammates", kind: "roles" },
  {
    path: ["sharing", "deliverToSessions"],
    label: "Shared notes reach native sessions, not only the dashboard",
    kind: "flag",
  },
] as const;

type Path = (typeof FIELDS)[number]["path"];
type Json = Record<string, unknown>;

const ROLES: readonly { value: ContributorRole; label: string }[] = [
  { value: "pm", label: "PMs" },
  { value: "engineer", label: "Engineers" },
];

const at = (obj: unknown, path: Path): unknown =>
  path.reduce<unknown>(
    (o, k) => (typeof o === "object" && o !== null ? (o as Json)[k] : undefined),
    obj,
  );

function put(obj: Json, path: Path, value: unknown): Json {
  const [head, leaf] = path;
  return { ...obj, [head]: { ...(obj[head] as Json | undefined), [leaf]: value } };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A settings save that lost a race says so in words, not as the engine's revision code. */
export function settingsProblem(error: ApiError): string {
  return error.reason === "REVISION_CONFLICT"
    ? "Someone changed these settings after you opened them. Reload to see their change, then try again."
    : problem(error);
}

/**
 * The project rules form, shared by a project and by its company's defaults. Only what the
 * person changes, plus what was already set at this level, is saved here; everything else keeps
 * following the level above.
 */
export function RulesForm({
  effective,
  stored,
  canEdit,
  inheritedFrom,
  onSave,
}: {
  effective: Rules;
  stored: Json;
  canEdit: boolean;
  inheritedFrom: string;
  onSave: (next: Json) => Promise<unknown>;
}) {
  const [draft, setDraft] = useState<Json>(effective as unknown as Json);
  const save = useAction(onSave);
  const changed = FIELDS.some((f) => !same(at(draft, f.path), at(effective, f.path)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    let next: Json = {};
    for (const f of FIELDS) {
      const value = at(draft, f.path);
      if (at(stored, f.path) !== undefined || !same(value, at(effective, f.path))) {
        next = put(next, f.path, value);
      }
    }
    await save.run(next);
  };

  return (
    <form className="card settings" onSubmit={submit}>
      {FIELDS.map((f) => {
        const value = at(draft, f.path);
        const own = at(stored, f.path) !== undefined;
        const id = f.path.join("-");
        return (
          <fieldset key={id} className="setting" disabled={!canEdit}>
            <legend>{f.label}</legend>
            <span className="origin">{own ? "Set here" : inheritedFrom}</span>
            {f.kind === "roles" ? (
              <div className="choices">
                {ROLES.map((r) => {
                  const list = value as ContributorRole[];
                  return (
                    <label key={r.value} className="choice">
                      <input
                        type="checkbox"
                        checked={list.includes(r.value)}
                        onChange={(e) =>
                          setDraft(
                            put(
                              draft,
                              f.path,
                              e.target.checked
                                ? ROLES.map((x) => x.value).filter(
                                    (v) => v === r.value || list.includes(v),
                                  )
                                : list.filter((v) => v !== r.value),
                            ),
                          )
                        }
                      />
                      {r.label}
                    </label>
                  );
                })}
              </div>
            ) : (
              <div className="choices">
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={value === true}
                    onChange={(e) => setDraft(put(draft, f.path, e.target.checked))}
                  />
                  Yes
                </label>
              </div>
            )}
          </fieldset>
        );
      })}
      <p className="hint pad-all">
        Viewers never open, close or join rooms or share notes, and approval always needs the
        approver's password in the dashboard, whatever these say.
      </p>
      {canEdit && (
        <div className="card-foot end">
          {save.error !== null && (
            <p className="error-text" role="alert">
              {settingsProblem(save.error)}
            </p>
          )}
          <button
            className="btn-line caps"
            type="button"
            disabled={!changed}
            onClick={() => setDraft(effective as unknown as Json)}
          >
            Undo changes
          </button>
          <button className="btn-dark caps" type="submit" disabled={!changed || save.busy}>
            Save settings
          </button>
        </div>
      )}
    </form>
  );
}

const plain = (v: unknown) => typeof v !== "object" || v === null || Array.isArray(v);
const show = (v: unknown) =>
  v === undefined ? "default" : Array.isArray(v) ? v.join(", ") || "nobody" : String(v);

function describe(before: unknown, after: unknown, prefix = ""): string[] {
  const keys = new Set([
    ...Object.keys((before as Json | null) ?? {}),
    ...Object.keys((after as Json | null) ?? {}),
  ]);
  const out: string[] = [];
  for (const k of keys) {
    const b = (before as Json | null)?.[k];
    const a = (after as Json | null)?.[k];
    if (same(a, b)) continue;
    if (plain(a) && plain(b)) {
      out.push(`${prefix}${k}: ${show(b)} to ${show(a)}`);
    } else out.push(...describe(b, a, `${prefix}${k}.`));
  }
  return out;
}

export function SettingsHistory({ url }: { url: string }) {
  const load = useApi<{ history: SettingsChange[] }>(`${url}/history`);
  // A failed read is said, never shown as "no changes".
  if (load.state === "error") {
    return (
      <>
        <SectionHead icon={Clock01Icon}>Changes</SectionHead>
        <section className="card">
          <ErrorState error={load.error} onRetry={load.reload} />
        </section>
      </>
    );
  }
  if (load.state !== "ready" || load.data.history.length === 0) return null;
  return (
    <>
      <SectionHead icon={Clock01Icon}>Changes</SectionHead>
      <section className="card">
        <ul className="rows">
          {load.data.history.slice(0, 20).map((h, i) => (
            <li key={i} className="row static">
              <span className="row-main">
                <span className="row-title">
                  {h.by?.name ?? "Someone"} on {day(h.at)}
                </span>
                <span className="row-sub wrap mono">
                  {describe(h.before, h.after).join("; ") || "no change"}
                </span>
              </span>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

export function ProjectSettings({ projectId }: { projectId: string }) {
  const url = `/settings/project/${projectId}`;
  const load = useApi<SettingsView<Rules>>(url);
  const save = useCallback(
    async (settings: Json) => {
      if (load.state !== "ready") return;
      await api(url, {
        method: "PUT",
        body: { expectedRevision: load.data.revision, settings },
      });
      load.reload();
    },
    [url, load],
  );
  return (
    <>
      <PageHead
        title="Project settings"
        description="Who may open, close and join rooms, and how teammates share notes."
      />
      <div className="page-body">
        <SectionHead icon={Settings02Icon}>Rooms and sharing</SectionHead>
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && (
          <RulesForm
            key={`form-${String(load.data.revision)}`}
            effective={load.data.effective}
            stored={load.data.stored}
            canEdit={load.data.canEdit}
            inheritedFrom="Company default"
            onSave={save}
          />
        )}
        <SettingsHistory
          key={`history-${load.state === "ready" ? String(load.data.revision) : ""}`}
          url={url}
        />
      </div>
    </>
  );
}
