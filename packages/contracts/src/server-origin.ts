/**
 * The one rule for where a device credential may go, shared by the connector and the companion:
 * `https` to any server (the certificate says who answers), `http` only to a literal loopback
 * address (an SSH forward or a server on this computer). The `localhost` name is refused for
 * http: what it resolves to is not under our control. No user name, path, query or fragment, so
 * an address cannot smuggle a credential or redirect requests to another prefix.
 */

/** Host names as they may be shown to a person and to an agent: nothing but a name or address. */
const PLAIN_HOST = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[0-9a-f:.]+\])$/;
const LOOPBACK = /^(?:127(?:\.\d{1,3}){3}|\[::1\])$/;

const refused = (why: string): Error =>
  Object.assign(new Error(`the server address ${why}`), { code: "INVALID_ORIGIN" });

/**
 * Whether Node was told to use proxy variables and one is set. Which one Node would follow for a
 * given address is its own business and is not predicted here.
 */
function proxySwitchedOn(env: NodeJS.ProcessEnv): boolean {
  const on =
    env.NODE_USE_ENV_PROXY === "1" ||
    [...process.execArgv, env.NODE_OPTIONS ?? ""].some((a) => a.includes("--use-env-proxy"));
  return (
    on &&
    Object.entries(env).some(([name, value]) => /^(?!no_)\w*_proxy$/i.test(name) && value !== "")
  );
}

export function serverOrigin(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refused("is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw refused("must start https://");
  if (url.username !== "" || url.password !== "") throw refused("must not hold a user or password");
  if (!PLAIN_HOST.test(url.hostname) || url.hostname.length > 253) {
    throw refused("has a host name with characters no server name has");
  }
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
    throw refused("must not carry a path or query");
  }
  if (url.protocol === "https:") {
    if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
      throw refused(
        "cannot be used while NODE_TLS_REJECT_UNAUTHORIZED=0 switches certificate checks off; unset it",
      );
    }
  } else {
    if (!LOOPBACK.test(url.hostname)) {
      throw refused("must be https:// (plain http is for loopback only: 127.0.0.1 or ::1)");
    }
    // Node's fetch has no way to go direct for one request without a new dependency, so a proxy
    // that could receive the credential unencrypted is a refusal.
    if (proxySwitchedOn(env)) {
      throw refused(
        "is plain http while a proxy is switched on, which could hand the proxy your key; " +
          "unset NODE_USE_ENV_PROXY, or use https",
      );
    }
  }
  return `${url.protocol}//${url.host}`;
}
