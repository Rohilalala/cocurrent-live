/**
 * The HTTPS half of the AWS deployment, exercised end to end on a laptop.
 *
 * Driven by infra/aws/local-https-check.sh, which brings the real
 * host/compose.aws.yaml stack up behind the real host/Caddyfile and hands this
 * script a domain and Caddy's own root CA. Certificates are validated NORMALLY:
 * the CA is added through NODE_EXTRA_CA_CERTS and a bad chain still fails. No
 * check is disabled anywhere in this file, and there is no option to.
 *
 * What it proves, in order:
 *   1. TLS works and plain http is redirected, not served.
 *   2. The session cookie is Secure, HttpOnly and SameSite=Lax through the proxy.
 *   3. A browser mutation from a wrong Origin, or with no Origin, is refused —
 *      including the host's own name over the wrong scheme, which is exactly
 *      what the reflected-Host fallback used to admit.
 *   4. The real connector pairs at an https DNS origin, and its credential file
 *      is owner-only.
 *   5. Context, upload and download all work over TLS, and an uploaded file
 *      comes back byte-identical.
 *
 * Nothing here is a substitute for the cloud gates. A laptop with two terminals
 * is not a second laptop, and Caddy's local CA is not Let's Encrypt.
 */

import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const DOMAIN = process.env.COCURRENT_DOMAIN ?? "pilot.localtest.me";
const LOCAL = process.env.COCURRENT_LOCAL_DIR ?? "";
const REPO = process.env.COCURRENT_REPO_ROOT ?? process.cwd();
const ORIGIN = `https://${DOMAIN}`;
const CLI = path.join(REPO, "packages/adapters/dist/pilot-cli.js");

if (LOCAL === "") throw new Error("COCURRENT_LOCAL_DIR is required");

const ADMIN_USER = "checkadmin";
const adminPassword = readFileSync(path.join(LOCAL, "secrets/admin_password"), "utf8").trim();

let failures = 0;
const results = [];

function check(name, condition, detail = "") {
  const passed = condition === true;
  if (!passed) failures += 1;
  results.push(`${passed ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `  — ${detail}`}`);
  console.log(results.at(-1));
}

/* ------------------------------------------------------------------- http */

let cookie = null;

async function call(method, routePath, body, { origin = ORIGIN, withCookie = true } = {}) {
  const headers = { accept: "application/json" };
  if (origin !== null) headers.origin = origin;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (withCookie && cookie !== null) headers.cookie = cookie;
  const response = await fetch(`${ORIGIN}${routePath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* a non-JSON body is itself the finding */
  }
  return { response, parsed };
}

/* ------------------------------------------------------------------- 1-2 */

const health = await fetch(`${ORIGIN}/healthz`, { redirect: "error" });
check("TLS: /healthz answers over a validated certificate", health.status === 200);

const plain = await fetch(`http://${DOMAIN}/healthz`, { redirect: "manual" });
check(
  "TLS: plain http is redirected, never served",
  plain.status >= 300 &&
    plain.status < 400 &&
    (plain.headers.get("location") ?? "").startsWith("https://"),
  `status ${String(plain.status)} -> ${plain.headers.get("location") ?? "(none)"}`,
);
check(
  "TLS: HSTS is set",
  (health.headers.get("strict-transport-security") ?? "").includes("max-age="),
);

const login = await call("POST", "/pilot/v1/auth/login", {
  username: ADMIN_USER,
  password: adminPassword,
});
check(
  "login: succeeds through the proxy",
  login.response.status === 200,
  JSON.stringify(login.parsed?.error ?? ""),
);

const setCookie = login.response.headers.get("set-cookie") ?? "";
check("cookie: Secure", /;\s*Secure/i.test(setCookie), setCookie.replace(/=[^;]+/, "=<redacted>"));
check("cookie: HttpOnly", /;\s*HttpOnly/i.test(setCookie));
check("cookie: SameSite=Lax", /;\s*SameSite=Lax/i.test(setCookie));
cookie = setCookie.split(";")[0];

/* --------------------------------------------------------------------- 3 */

const wrongOrigin = await call(
  "POST",
  "/pilot/v1/organizations",
  { name: "nope" },
  {
    origin: "https://lookalike.example",
  },
);
check("CSRF: a foreign Origin is refused", wrongOrigin.response.status === 403);

const httpOrigin = await call(
  "POST",
  "/pilot/v1/organizations",
  { name: "nope" },
  {
    origin: `http://${DOMAIN}`,
  },
);
check(
  "CSRF: our own host over http is refused, which the reflected Host used to admit",
  httpOrigin.response.status === 403,
);

const noOrigin = await call("POST", "/pilot/v1/organizations", { name: "nope" }, { origin: null });
check("CSRF: a missing Origin is refused", noOrigin.response.status === 403);

/* ------------------------------------------------------ a project to pair to */

const stamp = Date.now().toString(36);
const org = await call("POST", "/pilot/v1/organizations", { name: `check-org-${stamp}` });
check(
  "admin: organization created",
  org.response.status === 201,
  JSON.stringify(org.parsed?.error ?? ""),
);
const organizationId = org.parsed?.data?.id;

const project = await call("POST", "/pilot/v1/projects", {
  organizationId,
  name: `check-project-${stamp}`,
});
check(
  "admin: project created",
  project.response.status === 201,
  JSON.stringify(project.parsed?.error ?? ""),
);
const projectId = project.parsed?.data?.id;

const me = await call("GET", "/pilot/v1/auth/me");
const userId = me.parsed?.data?.user?.id;
const member = await call("POST", `/pilot/v1/projects/${projectId}/members`, {
  userId,
  authority: "pm",
  taskRole: "backend",
});
check(
  "admin: membership created",
  member.response.status === 201,
  JSON.stringify(member.parsed?.error ?? ""),
);

/* --------------------------------------------------------------------- 4 */

function runCli(args, { collect = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        COCURRENT_PILOT_HOME: path.join(LOCAL, "pilot-home"),
        COCURRENT_PILOT_NO_BROWSER: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (collect) collect(stdout, child);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const workspace = path.join(LOCAL, "workspace");

// `pair` prints a short code and then polls until a human approves it in the
// browser. Here the "human" is the cookie session above, approving through the
// same TLS entry point.
const pairing = new Promise((resolve) => {
  let approved = false;
  const child = spawn(
    process.execPath,
    [
      CLI,
      "pair",
      "--project",
      projectId,
      "--origin",
      ORIGIN,
      "--workspace",
      workspace,
      "--no-browser",
    ],
    {
      env: {
        ...process.env,
        COCURRENT_PILOT_HOME: path.join(LOCAL, "pilot-home"),
        COCURRENT_PILOT_NO_BROWSER: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", async (chunk) => {
    stdout += String(chunk);
    const code = /Enter this code in the dashboard:\s+(\S+)/.exec(stdout);
    if (code !== null && !approved) {
      approved = true;
      await call("POST", "/pilot/v1/device-pairings/preview", { userCode: code[1] });
      await call("POST", "/pilot/v1/device-pairings/approve", { userCode: code[1] });
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.on("close", (code) => resolve({ code, stdout, stderr }));
});

const paired = await pairing;
check(
  "connector: paired at an https DNS origin",
  paired.code === 0,
  paired.stderr.trim().split("\n").at(-1) ?? "",
);

const bindings = JSON.parse(readFileSync(path.join(LOCAL, "pilot-home/bindings.json"), "utf8"));
check(
  "connector: the stored binding is the https origin",
  bindings.some((binding) => binding.origin === ORIGIN),
  bindings.map((binding) => binding.origin).join(","),
);
const credentialFile = bindings[0]?.credentialFile;
check(
  "connector: the credential file is owner-only",
  credentialFile !== undefined && (statSync(credentialFile).mode & 0o077) === 0,
);

/* --------------------------------------------------------------------- 5 */

const identity = await runCli(["identity", "--workspace", workspace]);
check("connector: device identity over TLS", identity.code === 0, identity.stderr.trim());

const uploadPath = path.join(LOCAL, "upload-sample.md");
const uploadBody = `# through the proxy\n\nstamp ${stamp}\n`;
const { writeFileSync } = await import("node:fs");
writeFileSync(uploadPath, uploadBody, "utf8");
const upload = await runCli(["upload", uploadPath, "--workspace", workspace]);
check("connector: upload over TLS", upload.code === 0, upload.stderr.trim());

const files = await runCli(["files", "--workspace", workspace]);
check(
  "connector: the uploaded file is listed",
  files.stdout.includes("upload-sample.md"),
  files.stderr.trim(),
);

const smoke = await runCli(["smoke", "--workspace", workspace]);
check(
  "connector: smoke reports PASS over TLS",
  smoke.stdout.includes("RESULT: PASS"),
  smoke.stderr.trim(),
);

/* Byte-identical round trip, read back through the download route. */
const listed = /\b([0-9a-f-]{36})\b/.exec(files.stdout);
if (listed !== null) {
  const download = await fetch(
    `${ORIGIN}/pilot/v1/projects/${projectId}/files/${listed[1]}/download`,
    {
      headers: { authorization: `Bearer ${readFileSync(credentialFile, "utf8").trim()}` },
      redirect: "error",
    },
  );
  const body = await download.text();
  check("connector: the downloaded bytes are identical", body === uploadBody);
} else {
  check("connector: the downloaded bytes are identical", false, "no file id found in the listing");
}

console.log("");
console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${String(failures)})`);
process.exit(failures === 0 ? 0 : 1);
