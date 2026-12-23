import { CustomerSupportIcon, Settings01Icon } from "@hugeicons/core-free-icons";
import { useCallback } from "react";
import { api } from "../api.js";
import { day } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { Company, OperatorAction, ProjectSettings, SettingsView } from "../types.js";
import { useApi } from "../useApi.js";
import { SectionHead } from "../ui/Section.js";
import { ErrorState, Loading } from "../ui/States.js";
import { RulesForm, SettingsHistory } from "./ProjectSettings.js";

type Json = Record<string, unknown>;

const ACTION: Record<string, string> = {
  "company.created": "created the company with",
  "admin.restored": "made an admin:",
  "password.reset": "reset the password of",
  "sessions.revoked": "signed out everywhere:",
  "devices.revoked": "revoked every device of",
  "user.disabled": "disabled the account of",
  "user.enabled": "enabled the account of",
};

/** What an entry says after the actor's name. */
function described(a: OperatorAction): string {
  const who = a.target?.name ?? "someone";
  const team = a.team ?? "a team";
  switch (a.action) {
    case "member.added":
      return `added ${who} to the company as ${a.newRole ?? "member"}`;
    case "member.removed":
      return `removed ${who} from the company`;
    case "member.role_changed":
      return `changed the role of ${who} from ${a.oldRole ?? "?"} to ${a.newRole ?? "?"}`;
    case "team.created":
      return `created the team ${team}`;
    case "team.renamed":
      return `renamed the team ${a.previousTeam ?? "?"} to ${team}`;
    case "team.moved":
      return `moved the team ${team}`;
    case "team.removed":
      return `removed the team ${team}`;
    case "team.member_added":
      return `added ${who} to the team ${team}`;
    case "team.member_removed":
      return `removed ${who} from the team ${team}`;
    case "team.manager_added":
      return `made ${who} a manager of ${team}`;
    case "team.manager_removed":
      return `removed ${who} as a manager of ${team}`;
    default:
      return `${ACTION[a.action] ?? a.action} ${who}`;
  }
}

/** Defaults for every project in the company, and who changed its people and teams. */
export function CompanySettings({ company }: { company: Company }) {
  const url = `/settings/company/${company.id}`;
  const load = useApi<SettingsView<{ projectDefaults: ProjectSettings }>>(url);
  const save = useCallback(
    async (projectDefaults: Json) => {
      if (load.state !== "ready") return;
      await api(url, {
        method: "PUT",
        body: { expectedRevision: load.data.revision, settings: { projectDefaults } },
      });
      load.reload();
    },
    [url, load],
  );
  return (
    <>
      <PageHead
        title="Company settings"
        description={`Defaults for every project in ${company.name}. A project's own settings win.`}
      />
      <div className="page-body">
        <SectionHead icon={Settings01Icon}>Project defaults</SectionHead>
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && (
          <RulesForm
            key={`form-${String(load.data.revision)}`}
            effective={load.data.effective.projectDefaults}
            stored={(load.data.stored.projectDefaults as Json | undefined) ?? {}}
            canEdit={load.data.canEdit}
            inheritedFrom="Cocurrent default"
            onSave={save}
          />
        )}
        <SettingsHistory
          key={`history-${load.state === "ready" ? String(load.data.revision) : ""}`}
          url={url}
        />
        {company.role === "admin" && <SupportActions companyId={company.id} />}
      </div>
    </>
  );
}

function SupportActions({ companyId }: { companyId: string }) {
  const load = useApi<{ actions: OperatorAction[] }>(`/companies/${companyId}/operator-actions`);
  return (
    <>
      <SectionHead icon={CustomerSupportIcon}>Company history</SectionHead>
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
      {load.state === "ready" && (
        <section className="card">
          {load.data.actions.length === 0 ? (
            <p className="empty-row">No changes are recorded here yet.</p>
          ) : (
            <ul className="rows">
              {load.data.actions.map((a) => (
                <li key={a.id} className="row static">
                  <span className="row-main">
                    <span className="row-title">
                      {a.actor?.name ?? "Cocurrent support"} {described(a)}
                    </span>
                  </span>
                  <span className="row-id">{day(a.at)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </>
  );
}
