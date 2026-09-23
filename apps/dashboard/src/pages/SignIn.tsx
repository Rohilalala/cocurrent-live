import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useState, type FormEvent } from "react";
import { ApiError } from "../api.js";
import { useSession } from "../session.js";
import { useTitle } from "../shell/Header.js";
import { Icon } from "../ui/Icon.js";
import { Brand } from "../ui/Marks.js";

function signInProblem(e: unknown): string {
  if (!(e instanceof ApiError)) return "The server couldn't be reached. Try again.";
  if (e.code === "RATE_LIMITED") return "Too many attempts. Wait a minute, then try again.";
  if (e.code === "UNAUTHENTICATED" && /disabled/i.test(e.message))
    return "This account is disabled. Ask your company admin.";
  if (e.code === "UNAUTHENTICATED" || e.code === "INVALID_INPUT")
    return "The username or password is wrong.";
  return "The server couldn't sign you in. Try again.";
}

export function SignIn() {
  const { signIn } = useSession();
  useTitle("Sign in");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      await signIn(username.trim(), password);
    } catch (err) {
      setProblem(signInProblem(err));
      setBusy(false);
    }
  };

  return (
    <main className="centered">
      <div className="narrow">
        <Brand />
        <h1 className="lead-title">Sign in</h1>
        <p className="lead-text">Use the account your company admin gave you.</p>
        <form className="card form" onSubmit={submit}>
          <div className="field">
            <label htmlFor="username">Username</label>
            <input
              id="username"
              className="input"
              autoComplete="username"
              autoFocus
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              className="input"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          {problem !== null && (
            <p className="error-text" role="alert">
              {problem}
            </p>
          )}
          <button className="btn-dark caps" type="submit" disabled={busy}>
            {busy ? "Signing in" : "Sign in"} <Icon icon={ArrowRight01Icon} size={15} />
          </button>
        </form>
      </div>
    </main>
  );
}
