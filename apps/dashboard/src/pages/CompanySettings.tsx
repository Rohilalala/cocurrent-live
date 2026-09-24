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

/** Defaults for every project in the company, and what Cocurrent support did here. */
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
      <SectionHead icon={CustomerSupportIcon}>Cocurrent support</SectionHead>
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
      {load.state === "ready" && (
        <section className="card">
          {load.data.actions.length === 0 ? (
            <p className="empty-row">Cocurrent support hasn't changed anything here.</p>
          ) : (
            <ul className="rows">
              {load.data.actions.map((a) => (
                <li key={a.id} className="row static">
                  <span className="row-main">
                    <span className="row-title">
                      {a.actor?.name ?? "Cocurrent support"} {ACTION[a.action] ?? a.action}{" "}
                      {a.target?.name ?? "someone"}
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
