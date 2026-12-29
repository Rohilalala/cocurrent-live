import {
  Add01Icon,
  Building03Icon,
  Logout01Icon,
  UserAdd01Icon,
  UserMultiple02Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { day, plural, storageSize } from "../format.js";
import { useMe, useSignOut } from "../session.js";
import { useTitle } from "../shell/Header.js";
import type { OperatorCompany, OperatorUser } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { Brand } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { ErrorState, FormError, Loading } from "../ui/States.js";

const MIN_PASSWORD = 12;

/**
 * The operator console (D4): every company as counts and admins, every account, and the support
 * actions. It never shows company content. Granting access asks for the operator's own password.
 */
export function Operator() {
  useTitle("Operator console");
  const [signOutFailed, signOut] = useSignOut();
  const companies = useApi<{ companies: OperatorCompany[] }>("/operator/companies");
  const users = useApi<{ users: OperatorUser[] }>("/operator/users");
  const [dialog, setDialog] = useState<
    | { kind: "company" }
    | { kind: "account" }
    | { kind: "restore"; company: OperatorCompany }
    | { kind: "manage"; user: OperatorUser }
    | null
  >(null);
  const reload = () => {
    companies.reload();
    users.reload();
  };
  const close = () => setDialog(null);
  const everyone = users.state === "ready" ? users.data.users : [];

  return (
    <main className="centered">
      <div className="narrow console">
        <div className="pick-top">
          <Brand />
          <button className="btn-line caps" onClick={signOut}>
            Sign out <Icon icon={Logout01Icon} size={14} />
          </button>
        </div>
        {signOutFailed && (
          <p className="error-text" role="alert">
            Couldn't sign out. Try again.
          </p>
        )}
        <h1 className="lead-title">Operator console</h1>
        <p className="lead-text">
          Companies and accounts. Company projects and their context aren't visible here.
        </p>

        <SectionHead
          icon={Building03Icon}
          aside={
            <button className="btn-line caps" onClick={() => setDialog({ kind: "company" })}>
              New company <Icon icon={Add01Icon} size={14} />
            </button>
          }
        >
          Companies
        </SectionHead>
        {companies.state === "loading" && <Loading />}
        {companies.state === "error" && (
          <div className="card">
            <ErrorState error={companies.error} onRetry={companies.reload} />
          </div>
        )}
        {companies.state === "ready" && (
          <section className="card">
            {companies.data.companies.length === 0 ? (
              <p className="empty-row">No companies yet.</p>
            ) : (
              <ul className="rows">
                {companies.data.companies.map((c) => (
                  <li key={c.id} className="row static">
                    <span className="row-main">
                      <span className="row-title">{c.name}</span>
                      <span className="row-sub wrap">
                        {plural(c.members, "person", "people")}, {plural(c.projects, "project")},{" "}
                        {plural(c.devices, "active device")}
                        {c.lastActivityAt === null ? "" : `, last active ${day(c.lastActivityAt)}`}
                      </span>
                      <span className="row-sub wrap">
                        Storage: {storageSize(c.storageBytes)} of{" "}
                        {storageSize(c.storageLimitBytes)} used
                      </span>
                      <span className="row-sub wrap">
                        {c.admins.length === 0
                          ? "No admin"
                          : `Admins: ${c.admins.map((a) => a.name).join(", ")}`}
                      </span>
                    </span>
                    <button
                      className="btn-line caps"
                      aria-label={`Restore admin for ${c.name}`}
                      onClick={() => setDialog({ kind: "restore", company: c })}
                    >
                      Restore admin
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        <SectionHead
          icon={UserMultiple02Icon}
          aside={
            <button className="btn-line caps" onClick={() => setDialog({ kind: "account" })}>
              New account <Icon icon={UserAdd01Icon} size={14} />
            </button>
          }
        >
          Accounts
        </SectionHead>
        {users.state === "loading" && <Loading />}
        {users.state === "error" && (
          <div className="card">
            <ErrorState error={users.error} onRetry={users.reload} />
          </div>
        )}
        {users.state === "ready" && (
          <section className="card">
            <ul className="rows">
              {users.data.users.map((u) => (
                <li key={u.id} className="row static">
                  <span className="row-main">
                    <span className="row-title">
                      {u.name} <span className="mono muted">{u.username}</span>
                    </span>
                    <span className="row-sub wrap">
                      {u.companies.length === 0
                        ? "In no company"
                        : u.companies
                            .map((c) => (c.role === "admin" ? `${c.name} (admin)` : c.name))
                            .join(", ")}
                    </span>
                  </span>
                  {u.operator && <span className="tag">Operator</span>}
                  {u.disabled && <span className="tag danger">Disabled</span>}
                  <button
                    className="btn-line caps"
                    aria-label={`Manage ${u.name}`}
                    onClick={() => setDialog({ kind: "manage", user: u })}
                  >
                    Manage
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      {dialog?.kind === "company" && (
        <NewCompany users={everyone} onClose={close} onDone={reload} />
      )}
      {dialog?.kind === "account" && <NewAccount onClose={close} onDone={reload} />}
      {dialog?.kind === "restore" && (
        <RestoreAdmin company={dialog.company} users={everyone} onClose={close} onDone={reload} />
      )}
      {dialog?.kind === "manage" && (
        <Manage
          user={everyone.find((u) => u.id === dialog.user.id) ?? dialog.user}
          onClose={close}
          onDone={reload}
        />
      )}
    </main>
  );
}

function PasswordField({
  id,
  label,
  value,
  onChange,
  fresh = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  fresh?: boolean;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input"
        type="password"
        required
        minLength={fresh ? MIN_PASSWORD : undefined}
        autoComplete={fresh ? "new-password" : "current-password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/** Every operator form posts one request and closes on success. */
function usePost(onDone: () => void, onClose: () => void) {
  const post = useAction(
    useCallback(async (url: string, body: unknown) => {
      await api(url, { method: "POST", body });
      return true;
    }, []),
  );
  const send = async (url: string, body: unknown) => {
    if ((await post.run(url, body)) === true) {
      onDone();
      onClose();
    }
  };
  return { send, busy: post.busy, error: post.error };
}

function Actions({ busy, label, onClose }: { busy: boolean; label: string; onClose: () => void }) {
  return (
    <div className="modal-actions">
      <button className="btn-line caps" type="button" onClick={onClose}>
        Cancel
      </button>
      <button className="btn-dark caps" type="submit" disabled={busy}>
        {label}
      </button>
    </div>
  );
}

function NewCompany({
  users,
  onClose,
  onDone,
}: {
  users: readonly OperatorUser[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [name, setName] = useState("");
  const [admin, setAdmin] = useState("");
  const post = usePost(onDone, onClose);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void post.send("/organizations", { name: name.trim(), firstAdminUserId: admin });
  };
  return (
    <Dialog open title="New company" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="field">
          <label htmlFor="co-name">Name</label>
          <input
            id="co-name"
            className="input"
            required
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="co-admin">First admin</label>
          <select
            id="co-admin"
            className="input"
            required
            value={admin}
            onChange={(e) => setAdmin(e.target.value)}
          >
            <option value="" disabled>
              Choose an account
            </option>
            {users
              .filter((u) => !u.operator && !u.disabled)
              .map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name} ({u.username})
                </option>
              ))}
          </select>
        </div>
        <FormError error={post.error} />
        <Actions busy={post.busy} label="Create company" onClose={onClose} />
      </form>
    </Dialog>
  );
}

function NewAccount({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const post = usePost(onDone, onClose);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void post.send("/users", {
      username: username.trim(),
      displayName: displayName.trim(),
      password,
    });
  };
  return (
    <Dialog open title="New account" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">
          Give the person their password another way; it isn't shown again. A company admin then
          adds them to the company by username.
        </p>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="acc-username">Username</label>
            <input
              id="acc-username"
              className="input mono"
              required
              autoComplete="off"
              pattern="[a-zA-Z0-9._\-]{3,64}"
              title="3 to 64 letters, digits, dots, dashes or underscores"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="acc-name">Name</label>
            <input
              id="acc-name"
              className="input"
              required
              maxLength={120}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>
        </div>
        <PasswordField
          id="acc-password"
          label="Password"
          value={password}
          onChange={setPassword}
          fresh
        />
        <FormError error={post.error} />
        <Actions busy={post.busy} label="Create account" onClose={onClose} />
      </form>
    </Dialog>
  );
}

function RestoreAdmin({
  company,
  users,
  onClose,
  onDone,
}: {
  company: OperatorCompany;
  users: readonly OperatorUser[];
  onClose: () => void;
  onDone: () => void;
}) {
  const members = users.filter((u) =>
    u.companies.some((c) => c.id === company.id && c.role === "member"),
  );
  const [userId, setUserId] = useState("");
  const [password, setPassword] = useState("");
  const post = usePost(onDone, onClose);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void post.send(`/operator/companies/${company.id}/admins`, { userId, password });
  };
  return (
    <Dialog open title={`Restore an admin for ${company.name}`} onClose={onClose}>
      {members.length === 0 ? (
        <p className="hint">
          Everyone in {company.name} is already an admin, or it has no members. Only someone already
          in the company can be made its admin.
        </p>
      ) : (
        <form className="stack" onSubmit={submit}>
          <p className="hint">
            The company's admins see that you did this in their company settings.
          </p>
          <div className="field">
            <label htmlFor="restore-user">Make admin</label>
            <select
              id="restore-user"
              className="input"
              required
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
            >
              <option value="" disabled>
                Choose a member
              </option>
              {members.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name} ({u.username})
                </option>
              ))}
            </select>
          </div>
          <PasswordField
            id="restore-password"
            label="Your password"
            value={password}
            onChange={setPassword}
          />
          <FormError error={post.error} />
          <Actions busy={post.busy} label="Make admin" onClose={onClose} />
        </form>
      )}
    </Dialog>
  );
}

function Manage({
  user,
  onClose,
  onDone,
}: {
  user: OperatorUser;
  onClose: () => void;
  onDone: () => void;
}) {
  const me = useMe();
  const self = user.id === me.user.id;
  const [newPassword, setNewPassword] = useState("");
  const [password, setPassword] = useState("");
  const [enablePassword, setEnablePassword] = useState("");
  const [done, setDone] = useState("");
  const run = useAction(
    useCallback(
      async (path: string, body: unknown, said: string) => {
        await api(`/operator/users/${user.id}/${path}`, { method: "POST", body });
        setDone(said);
        setNewPassword("");
        setPassword("");
        setEnablePassword("");
        onDone();
        return true;
      },
      [user.id, onDone],
    ),
  );
  const act = (path: string, body: unknown, said: string) => {
    setDone("");
    void run.run(path, body, said);
  };
  return (
    <Dialog open wide title={user.name} onClose={onClose}>
      <div className="stack">
        <p className="hint">
          Each action is recorded where the admins of {user.name}'s companies can read it.
        </p>
        {done !== "" && (
          <p className="notice" role="status">
            {done}
          </p>
        )}
        <FormError error={run.error} />
        <div className="op-actions">
          <div>
            <div className="row-title">Sign out everywhere</div>
            <div className="row-sub wrap">
              Ends every browser session. Paired devices keep working.
            </div>
          </div>
          <button
            className="btn-line caps"
            disabled={run.busy}
            onClick={() => act("sign-out", {}, `${user.name} is signed out everywhere.`)}
          >
            Sign out
          </button>
          <div>
            <div className="row-title">Revoke devices</div>
            <div className="row-sub wrap">
              Every paired device stops working at once and must be paired again.
            </div>
          </div>
          <button
            className="btn-line caps"
            disabled={run.busy}
            onClick={() => act("revoke-devices", {}, `${user.name}'s devices are revoked.`)}
          >
            Revoke
          </button>
          {!self && !user.disabled && (
            <>
              <div>
                <div className="row-title">Disable account</div>
                <div className="row-sub wrap">
                  They can't sign in, and their sessions and devices stop working.
                </div>
              </div>
              <button
                className="btn-line caps danger"
                disabled={run.busy}
                onClick={() => act("disable", {}, `${user.name}'s account is disabled.`)}
              >
                Disable
              </button>
            </>
          )}
        </div>
        {user.disabled && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              act("enable", { password: enablePassword }, `${user.name}'s account is enabled.`);
            }}
          >
            <fieldset className="relations">
              <legend>Enable account</legend>
              <p className="hint">They can sign in again. Devices revoked earlier stay revoked.</p>
              <PasswordField
                id="enable-password"
                label="Your password"
                value={enablePassword}
                onChange={setEnablePassword}
              />
              <button className="btn-dark caps" type="submit" disabled={run.busy}>
                Enable
              </button>
            </fieldset>
          </form>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            act(
              "password",
              { newPassword, password },
              `${user.name}'s password is reset. They're signed out everywhere.`,
            );
          }}
        >
          <fieldset className="relations">
            <legend>Reset password</legend>
            <p className="hint">
              Signs them out everywhere. Give them the new password another way.
            </p>
            <div className="grid-2">
              <PasswordField
                id="new-password"
                label={`New password, ${String(MIN_PASSWORD)} or more characters`}
                value={newPassword}
                onChange={setNewPassword}
                fresh
              />
              <PasswordField
                id="reset-password"
                label="Your password"
                value={password}
                onChange={setPassword}
              />
            </div>
            <button className="btn-dark caps" type="submit" disabled={run.busy}>
              Reset password
            </button>
          </fieldset>
        </form>
      </div>
    </Dialog>
  );
}
