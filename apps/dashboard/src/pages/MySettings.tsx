import { ArrowLeft01Icon, PaintBoardIcon } from "@hugeicons/core-free-icons";
import { useCallback } from "react";
import { api } from "../api.js";
import { useMe } from "../session.js";
import { useTitle } from "../shell/Header.js";
import { applyTheme, type Theme } from "../theme.js";
import type { SettingsView } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Brand } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { ErrorState, Loading } from "../ui/States.js";
import { settingsProblem } from "./ProjectSettings.js";

const THEMES: readonly { value: Theme; label: string; text: string }[] = [
  { value: "system", label: "System", text: "Follow your computer's light or dark setting." },
  { value: "light", label: "Light", text: "Always light." },
  { value: "dark", label: "Dark", text: "Always dark." },
];

/** Settings that belong to the signed-in person only (D10). */
export function MySettings() {
  const me = useMe();
  useTitle("Your settings");
  const url = `/settings/user/${me.user.id}`;
  const load = useApi<SettingsView<{ theme: Theme }>>(url);
  const save = useAction(
    useCallback(
      async (theme: Theme, revision: number) => {
        await api(url, {
          method: "PUT",
          body: { expectedRevision: revision, settings: { theme } },
        });
        return true;
      },
      [url],
    ),
  );
  return (
    <main className="centered">
      <div className="narrow wide">
        <div className="pick-top">
          <Brand />
          <Link className="btn-line caps" to={{ name: "pick" }}>
            <Icon icon={ArrowLeft01Icon} size={14} /> Your projects
          </Link>
        </div>
        <h1 className="lead-title">Your settings</h1>
        <p className="lead-text">
          Signed in as {me.user.displayName} (<span className="mono">{me.user.username}</span>).
        </p>
        <SectionHead icon={PaintBoardIcon}>Appearance</SectionHead>
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && (
          <fieldset className="card settings" disabled={save.busy}>
            <legend className="visually-hidden">Theme</legend>
            {THEMES.map((t) => (
              <label key={t.value} className="option-row">
                <input
                  type="radio"
                  name="theme"
                  value={t.value}
                  checked={load.data.effective.theme === t.value}
                  onChange={() =>
                    // Applied here, behind useAction's guard: a save answered after a sign-out
                    // or a sign-in as someone else paints nothing.
                    void save.run(t.value, load.data.revision).then((saved) => {
                      if (saved === true) applyTheme(t.value);
                      load.reload();
                    })
                  }
                />
                <span>
                  <span className="row-title">{t.label}</span>
                  <span className="row-sub">{t.text}</span>
                </span>
              </label>
            ))}
            {save.error !== null && (
              <p className="error-text pad-all" role="alert">
                {settingsProblem(save.error)}
              </p>
            )}
          </fieldset>
        )}
      </div>
    </main>
  );
}
