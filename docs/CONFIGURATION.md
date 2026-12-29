# Configuration reference

## How configuration is loaded

**From the process environment only.** There is no `.env` file support and no
config file for the server: `apps/server/src/config.ts` and
`apps/server/src/pilot/config.ts` read `process.env` directly and nothing else.
Nothing in this repository loads `dotenv`, so a `.env` file placed in the
working directory has no effect and none is provided.

Export the variables in the shell that starts the process, or put them on the
command line in front of it. Values are never logged.

No default database URL is invented. A missing prerequisite surfaces through
readiness or a startup refusal rather than silently connecting somewhere
unintended.

## Server

`index.js` reads all of these. `pilot-serve-cli.js` reads the database URL, the request timeout and
the statement names switch. `demo-cli.js`, `migrate-cli.js` and `pilot-bootstrap-cli.js` use only
the database URL, so their statements are always named.

| variable | default | meaning |
|---|---|---|
| `COCURRENT_DATABASE_URL` | — | **required.** PostgreSQL connection string for the coordination store. |
| `COCURRENT_HOST` | `127.0.0.1` | listen interface. The API is a private-interface service by design. |
| `COCURRENT_PORT` | `4310` | listen port for `index.js`. Not used by `pilot-serve-cli.js`. |
| `COCURRENT_MAX_BODY_BYTES` | `1048576` | request body limit. Must be a positive integer. |
| `COCURRENT_REQUEST_TIMEOUT_MS` | `15000` | request timeout. Must be a positive integer. `pilot-serve-cli.js` also uses it as the socket idle timeout (a stalled request body is closed) and exits 2 on an invalid value. |
| `COCURRENT_DB_STATEMENT_NAMES` | `on` | `off` runs every database statement unnamed instead of as a named prepared statement (docs/OPERATIONS.md, "Named statements"). Read by `pilot-serve-cli.js` and `index.js`. Any value but `on` or `off` is a configuration problem; `pilot-serve-cli.js` exits 2 on it. |

A non-integer or non-positive value for the three numeric variables is reported
as a configuration problem and the fallback is used.

## Pilot surface (`/pilot/v1`)

| variable | default | meaning |
|---|---|---|
| `COCURRENT_PILOT_ENABLED` | `0` | `1` mounts `/pilot/v1`. Off means those routes do not exist, so upgrading a binary alone adds no routes to an existing deployment. |
| `COCURRENT_PILOT_DATA_DIR` | — | **required when enabled, and must be absolute.** Private directory for uploaded bytes. Never point it at a source worktree. |
| `COCURRENT_COMPANY_STORAGE_BYTES` | `5368709120` (5 GiB) | bytes one company may store: room blobs, uploaded files, reference documents and snapshot manifests together (docs/SECURITY.md "Storage limits"). A whole number above 0; anything else is a problem and the server does not start. Change it and restart. |
| `COCURRENT_PILOT_WEB_DIR` | — | absolute path to the built dashboard, `apps/dashboard/dist`. Unset means the dashboard is not served, and the API still works. |
| `COCURRENT_PILOT_PORT` | `4319` | `pilot-serve-cli.js` only. Must be an integer in 1–65535. `demo-cli.js` takes its port from its config file. |
| `COCURRENT_PILOT_SECURE_COOKIES` | `0` | `1` forces `Secure` on the session cookie. Set it behind HTTPS; leaving it on over plain loopback HTTP prevents the cookie from being stored. |
| `COCURRENT_PILOT_ALLOWED_ORIGINS` | own origin | comma-separated extra origins accepted by the CSRF check. |
| `COCURRENT_PILOT_TRUST_PROXY` | off | Used by `pilot-serve-cli.js` only; `demo-cli.js` ignores it but, with the pilot enabled, also exits 2 on a bad value. Comma-separated IP addresses or CIDR blocks of the reverse proxy in front of the pilot; `X-Forwarded-For`/`-Proto` are believed only from those peers, so the login and pairing rate limits key on the real client. Never `true`, a hop count or a hostname. Each entry must be at least /8 (IPv4) or /32 (IPv6) long and lie wholly inside a private, loopback or link-local range (10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, fc00::/7, fe80::/10, ::1), because the proxy is always a sibling container or the same host; a single address counts as /32 or /128. CGNAT `100.64.0.0/10` (Tailscale addresses, for one) is refused, as are public ranges and IPv6 zone ids (`%eth0`). Any other value is a problem and the process exits 2 before touching the database. Off, every request behind a proxy shares the proxy's address, so one client's failed logins lock that username out for everyone and pairing creation shares one throttle. Set it whenever a proxy is in front (`infra/compose.staging.yaml` names Caddy's pinned address). |
| `COCURRENT_PILOT_SESSION_TTL_HOURS` | `12` | browser session lifetime. |

`pilot-serve-cli.js` listens on `127.0.0.1` unless `COCURRENT_PILOT_HOST` is exactly `0.0.0.0`, the one other value it accepts (any other exits 2). Only the container image sets `0.0.0.0`; its port is published on host loopback (`infra/compose.product.yaml`) or not at all (`infra/compose.staging.yaml`).

The dashboard is built with `corepack pnpm --filter @cocurrent/dashboard build`
and its `dist/` is served as it is on disk, under the server's CSP header
(same-origin scripts, styles, fonts and requests only). Nothing may be inlined
into the build: an inline style or script is blocked.

## Room verification: the web server and the checks service

Two processes (D07). The web server (`pilot-serve-cli.js`) asks; the **checks service**
(`checks-serve-cli.js`, the same image) runs. Only the service reads the checks file, the harness
folders and the starting repositories, and only it talks to Docker. It has no database and needs no
network. They meet on a Unix socket in a folder both can reach. The web server cannot run a check by
itself, in development either.

The web server refuses to start (exit 2, before touching the database) unless exactly one of these
is set; an empty value counts as unset.

| variable (web server) | meaning |
|---|---|
| `COCURRENT_CHECKS_SOCKET` | absolute path of the checks service's socket. Room verification on. The service need not be up yet. |
| `COCURRENT_COLLAB_VERIFICATION` | exactly `off`: serve without room verification. Every room reports `setup_required` and `/readyz` answers 503. Any other value, or both variables at once, exits 2. |
| `COCURRENT_COMPARE_SOCKET` | optional, both sides: absolute path of the compare service's socket (`compare-serve-cli.js`, `infra/compose.compare.yaml`). Teammates' saved work is compared. Unset: nothing is compared and companions send nothing more. |

| variable (checks service) | meaning |
|---|---|
| `COCURRENT_CHECKS_FILE` | **required.** Absolute path of the checks file (below). |
| `COCURRENT_CHECKS_SOCKET` | **required.** Absolute path the service listens on (mode 0660); the web server's value. |
| `COCURRENT_PILOT_DATA_DIR` | **required.** The web server's data directory. The service reads saved files from `collab/<room>/blobs` in it and writes nothing there. |
| `COCURRENT_CHECKS_CONCURRENT` | how many checks run at once, 1 (default) to 16. |
| `COCURRENT_RELEASE_ID` | as for the web server: in every log line. |

The checks file is a JSON **list, one entry per project**. An empty list is accepted: a project's
id exists only once the project does. The service reads the file again when it changes, without a
restart (write it beside and rename it, so that half a file is never read).

| field | meaning |
|---|---|
| `pilotProjectId` | the project's id (the UUID in its dashboard address). One entry per project. |
| `baselineRef` | the branch rooms may start from, as a full name: `refs/heads/main`. |
| `baselineRepository` | absolute path to a Git repository holding that branch and every room's starting commit. Must exist at startup. The server only reads it; keeping it up to date (fetching) is the operator's job. |
| `trustedRoot` | absolute path to the operator's trusted harness directory. Must exist at startup. |
| `trustedInventory` | non-empty list of `{ path, sha256 }` for every file in `trustedRoot`; re-verified on every run and whenever the Checks page shows them. Anything unlisted there blocks approval and refuses the run. |
| `privateRoot` | absolute path to the runner's private work area (one subdirectory per attempt). |
| `imageRef` | the check image, pinned by digest: `name@sha256:<64 hex>`. |
| `profile` | the check profile this operator is prepared to run. No two entries may hash to one digest (give each its own `profileId`). |

`node apps/server/dist/checks-entry-cli.js` prints one entry, with `trustedInventory`,
`profile.fixtureDigest` and `profile.runnerImageDigest` computed. It needs `--project <id>`,
`--repository <dir>`, `--work <dir>` (`privateRoot`), `--trusted <dir>`, `--image <name@sha256:…>` and
at least one `--accept <acceptance id>`. Optional: `--ref` (`refs/heads/main`), `--harness`
(`run-check.mjs`), `--profile-id` (`profile.<project id>`), `--platform` (this machine's). It prints
limits of 120 s, 1 GiB, 1 CPU, 256 processes, 64 KiB of output and 256 MiB of scratch: edit them as
the project needs, which changes the check's digest but not `fixtureDigest`. Run it again after any
change to the trusted folder. It exits 2 with the reason for what the service would refuse, a link in
the trusted folder included. It reads nothing inside the repository or the image.

The repository must be **owned by the user the service runs as** (uid 1000 in Compose), or Git
refuses to read it ([STAGING.md](STAGING.md) "Turn checks on").

The service exits 2 at start with every reason for: a file that is not such a list, two entries for
one project or with one digest, a branch that is not a full name, a relative or missing directory,
an empty or malformed inventory (a path that is not plain, such as `./x`, or one listed twice), a
profile that does not match the schema, or any entry the runner's gate refuses (an image that is not
the one the profile names, a file list that is not the profile's `fixtureDigest`;
[VERIFICATION.md](VERIFICATION.md#check-profile)). A **changed** file that fails any of this is not
taken: the one before it stays in use, the Checks page says so in a note that blocks nothing and the
service's log says why. What
goes wrong while it runs is a problem of that entry, shown on the Checks page and refusing approval:
a listed file that is missing, changed, unreadable, reached through a link or holds what looks like a
credential, an unlisted file, a starting repository that is gone, or whose `baselineRef` Git cannot
read, a work folder the service cannot write, an image that is not loaded, is for another platform or
declares a volume.

The harness folder may hold **only what is listed**: anything else in it blocks approval.

**Nothing is verified until the project's approver approves the check** on the dashboard's Checks
page (with their password, bound to the digest shown). The page shows the harness files' text;
they are **readable by every member of the project**, so keep secrets out of them. Approval is
refused while the entry has a problem (above). A binary file or one too large to show is approved by
name and hash. A room is given its check and starting
commit when it is opened, or once later from its page; both are permanent. A run uses the
project's own entry, and only while it hashes to the digest the room was set up with: change the
entry and rooms already set up report `setup_required` (open new ones after approving).

The service's host needs a Docker daemon it can reach, and the check image present locally
(`--pull never`). **The Docker socket is the same as root on that host**: the service is the only
process that gets it.

**On the host that runs checks set `kernel.yama.ptrace_scope` to 1** (Ubuntu's
default; some distributions ship 0 or no Yama). Without it a check that judges
from outside can still be tampered with by the code it checks
([SECURITY.md](SECURITY.md#abuse-matrix-cc-024)).

The runner runs a check only in the shape and within the ceilings given in
[VERIFICATION.md](VERIFICATION.md#check-profile); the project may hold 50,000
files, 25 MiB each, 1 GiB together. Size `memoryBytes` to include the scratch
the check really uses (`tmpfsBytes` is memory), and the Docker host to include
`memoryBytes`. Before a run the service wants two copies of the project and 2 GiB free on the
volume of `privateRoot`; with less the run waits, the room and the Checks page say so, and the
service's log says how much it needs and how much is free.

The service's own memory is 1 GiB in `infra/compose.checks.yaml`. Measured there with 49,000 files
of 1 GiB and two saves of 20 MiB: at most about 430 MiB for one run, and two at once fit. Raise the
limit by about 450 MiB for each further run at once on projects that large.
With a `check.json` the project is mounted, not copied into memory: what counts
towards `memoryBytes` is what the commands use and what they write into the
`writable` and `produces` folders and `/tmp`, each of which holds at most
`tmpfsBytes`.

A check for a customer's project:

1. An image from a digest-pinned Node 24 image with the dependencies installed
   at `/node_modules` (other languages: a recipe, below), built where the network
   is, with no `VOLUME`. `name@` and its digest
   (`docker image inspect --format '{{.ID}}'` on a containerd image store; a
   registry digest otherwise) is the `--image` of step 3.
2. A trusted folder: `apps/runner/src/check-harness.mjs` copied as
   `run-check.mjs`, a `check.json` naming the participants' paths and the
   commands, and under `protected/` the tests, their configuration and
   `package.json`.
3. `node apps/server/dist/checks-entry-cli.js` prints the checks file's entry
   for that folder and image, with every digest computed (above). Before each run
   the runner refuses the check if the folder holds anything but the listed files
   and folders (a `.DS_Store` counts), because the approver approves only those.

`candidate` names what is taken from the saved work, and each path in it must
hold something, or the run is `setup_required`. **A pass accounts for everything
that was saved.** Every path a participant saved, changed or deleted has to be
taken (under `candidate`), replaced by your file at the same path in
`protected/` or by what a command built into its `produces` folder, or named in `ignored`, a list at the
top of `check.json` of files and folders (no patterns) that need no check, such
as `["README.md", "docs"]`. It may not be or hold a candidate path; inside one it
may only name a `package.json` or `node_modules`, which are never taken. If
anything else is left, the check still runs: a failure stays a failure, and a
pass becomes `incomplete`, which covers no acceptance. The result names them in
`leftOut`, and the saved files not looked at because yours or the build's were
used instead in `replaced`, each
`{ "paths": [{ "path", "sessions" }], "count" }` with at most 20 paths.

**Never let a tool look for tests in a candidate path.** A test it finds there
is loaded into the process that judges and can write the verdict (with the Jest
command below without `--roots`, a saved `src/zz.test.js` passes broken work).
Name yours: Jest `--roots "<rootDir>/test"`, Vitest `--dir test`, `node --test`
with files or a glob pattern (Node 24 does not take a folder).

The harness, `check.json` and `protected/` belong at the top of the trusted
folder; anywhere else the check is refused.

The project is **read-only** while the check runs. A command writes only to
`/tmp` (emptied before every command) and to the folders `check.json` names:

- `produces` (per command): folders the command builds into. Each is emptied
  before it, must hold a file afterwards and stays for the later commands. It
  may lie inside a candidate path (generated code).
- `writable` (once, at the top): folders for caches and scratch, emptied before
  every command, outside every candidate and protected path.

At most 32 folders in all, none inside another, none in, around or at a
protected file, and nothing in `node_modules` but a `.name` cache. No program
can be run from any of them (`noexec`), nor from `/tmp`, except from the folders
a top-level `runnable` list names, each also under `produces`, such as
`"runnable": ["target"]`: for a language whose tool builds a program and runs
it (Go, Rust, C, C++). It is part of `check.json`, so the approver approves it.
What it changes is in [SECURITY.md](SECURITY.md#folders-that-may-run-programs).
A tool that insists on writing beside its sources cannot work.

`minPassed` counts a Jest or Vitest JSON report, or a JUnit XML report, written
to the path the command is given as `{report}`: a file, or a folder whose
`.xml` files are all read (Maven Surefire, Gradle and the JUnit console write a
folder). Failed, erroring and skipped tests are not passes, any failure or error
means not proven, and so does a report that is cut off, is not XML, has a
DOCTYPE or an entity of its own, or is of another kind. A tool's own retry
(`flakyFailure`) counts as a failure. A failed command whose output names a read-only
error says so; some tools report another error, such as `ENOENT` on `mkdir`.
What holds and what does not is in
[SECURITY.md](SECURITY.md#what-holds-in-the-starting-harnesss-check-and-what-does-not).

`check.json` files that ran, each with its tests under `protected/test/`,
`package.json` (and the tool's configuration) under `protected/`, and the tool
installed in the image at `/node_modules`:

Vitest 5.0.3. It writes its bundled configuration into `node_modules/.vite-temp`,
so that folder has to be writable:

```json
{ "candidate": ["src"],
  "writable": ["node_modules/.vite-temp"],
  "commands": [ { "name": "test", "minPassed": 2,
    "run": ["node", "/node_modules/vitest/vitest.mjs", "run", "--dir", "test",
      "--reporter=default", "--reporter=json", "--outputFile.json={report}"] } ] }
```

Jest 30 (its cache is in `/tmp`):

```json
{ "candidate": ["src"],
  "commands": [ { "name": "test", "minPassed": 2,
    "run": ["node", "/node_modules/jest/bin/jest.js", "--ci", "--roots", "<rootDir>/test",
      "--json", "--outputFile={report}"] } ] }
```

A judge of its own that starts the candidate's server as a child process and
calls it over `127.0.0.1` (`node --test`, nothing installed). Copy
`apps/runner/src/check-reporter.mjs` into `protected/`: `node --test` ends with 0
when it ran no test, so count them.

```json
{ "candidate": ["src"],
  "commands": [ { "name": "test", "minPassed": 2,
    "run": ["node", "--test", "--test-reporter=spec", "--test-reporter-destination=stdout",
      "--test-reporter=./check-reporter.mjs", "--test-reporter-destination={report}",
      "test/server.test.mjs"] } ] }
```

Other tools, tried:

| Tool | What it needs |
|---|---|
| `tsc --noEmit` | Nothing. With `incremental` it cannot write its file: turn that off, or name a folder for it. |
| `tsc` build | `produces: ["dist"]`. |
| tsx | Nothing. |
| Vitest snapshots | The snapshot files under `protected/`. |
| Vitest coverage | `--coverage.reportsDirectory=/tmp/cov`. |
| Jest with ts-jest | Nothing. |
| Jest with `@swc/jest` | Cannot work: it runs a native file that it copies itself. |
| Vite build | `produces: ["dist"]` and `writable: ["node_modules/.vite-temp"]`. |
| ESLint | `--config eslint.config.js`, or a saved configuration in `src` wins. |
| npm workspace | A link in the image, `/node_modules/@shop/lib -> /candidate/packages/lib`, and every `package.json` under `protected/`. |

### Other languages

One tried recipe per language is in `apps/runner/recipes/<language>/`: a
Dockerfile (base images pinned by digest, Node copied beside the language's own
tools, dependencies installed at build time), a `check.json`, `protected/` with
the operator's tests, a sample project and a note on what to change. The
harness is the same one. To use one: copy its `check.json` and `protected/`,
and the harness as `run-check.mjs`, into a new trusted folder, build the image
from its Dockerfile and print the entry with `checks-entry-cli` (above). Every
sample passes within the limits it prints (120 s, 1 CPU, 1 GiB, 256 MiB of
scratch; Go takes about 20 s); raise them as the project grows. Each recipe is built and run in real containers by
`.github/workflows/recipes.yml`, on linux/arm64, on Alpine images.

| Language | Test tool | What it needs | Image | Known limits |
|---|---|---|---|---|
| JavaScript, TypeScript | Jest, Vitest, `node --test` | See above | about 350 MB | Native addons built from the project cannot load. |
| Python | pytest | Nothing more | 290 MB | Sources come last on the import path: a module named like an installed one is not found. |
| Ruby | RSpec | The recipe's `run_specs.rb` | 320 MB | As Python, for `lib/`. |
| PHP | PHPUnit (phar) | Nothing more | 340 MB | Composer packages are installed in the image; the tests require the sources. |
| Java | JUnit console | A build command (`build.mjs`) | 750 MB | Maven and Gradle are not tried; resources are not copied. |
| Go | `go test` through gotestsum | `runnable` | 760 MB | No cgo. The standard library is compiled in every run. |
| Rust | cargo-nextest | `runnable` | 1.5 GB | Only the integration test the check names; unit tests among the sources are not run. |
| C# (.NET 9) | xUnit v3 | The sources as a library of their own | 1.2 GB | Participants' project files are never built. |
| C, C++ | GoogleTest | `runnable` | 530 MB | Files directly in `src/`. A test a source file registers is counted with the operator's. |

In every recipe the tests run in the same process as the code they test, so what
[SECURITY.md](SECURITY.md#what-holds-in-the-starting-harnesss-check-and-what-does-not)
says of such a judge holds for each.

**Cannot be checked:** programs that only build or run on an iPhone, iPad or
other Apple system, a Mac, or Windows (Swift and Objective-C apps for Apple
platforms, .NET Framework, WPF and WinForms, Windows drivers), and Android apps
that need an emulator. The check runs in a Linux container with no network, no
devices and no window system.

**Limits of every check:** at most 10 minutes; `/tmp` and every `produces` and
`writable` folder are memory, each at most 2 GiB (`tmpfsBytes`), and all of them
count towards `memoryBytes`, at most 4 GiB. A build that keeps no cache between
runs compiles everything each time.

Joins always follow the project's room
settings (`settingsJoinPolicy`, company dashboard D9): project members whose
role is in `rooms.join` (PM and engineer by default; viewers never). There is
no variable that changes who may join.

`GET /healthz` is liveness only. `GET /readyz` is 200 only when the database is
reachable, the schema is fully migrated, verification has started (not shutting
down) and `docker info` answers within 5 s; otherwise 503, and it answers within
2 s even when the database does not. On the public port it is a bare
`{"ready":…}`; the per-check breakdown (`config`, `database`, `migrations`,
`verification`) and `GET /metrics` are served only on the operator listener
(`COCURRENT_OPERATOR_PORT`, below). Scheduler events (`executed`, `retrying`,
`degraded`, `draining`, …) and the start-up lines go to stderr; stdout carries
only the one-JSON-line-per-request log. Both are described in
[OPERATIONS.md](OPERATIONS.md#failure-detection).

How many checks run at once is the checks service's setting, `COCURRENT_CHECKS_CONCURRENT`
(1 to 16, default 1); the web server takes the number from it. Each running check uses the check
profile's memory and CPUs, so size it to the host. A newer save never cancels a running check.

On SIGTERM or SIGINT the process reports not ready, aborts an in-flight run
without recording it (its dispatch stays pending), closes and exits 0. On the
next start every pinned open room is resumed, pending work included.

A room whose project has no approved check reports `setup_required`. The product Compose stack
(`infra/compose.product.yaml`) sets `COCURRENT_COLLAB_VERIFICATION=off`; adding
`infra/compose.checks.yaml` turns checks on ([STAGING.md](STAGING.md)).

**A fault of the server is never a result.** When Git cannot read the starting repository or the
room's starting commit, a saved file cannot be read for any reason but its being absent or a link,
Git or the disk fails while the project is prepared or written out, the work folder cannot be written,
or Docker does not answer or has no space, the run records nothing: the service logs `a run failed`
with the reason, the work stays pending, and it is tried again with a short back-off, then on the next
save or restart. A fault of the setup or of the saved work (a check that does not match its approval,
changed trusted files, a saved change the admission rules refuse, a project the runner cannot lay
out, an image that is not loaded or that Docker will not create a container from) is recorded as
`setup_required`. An image without Node at `/usr/local/bin/node` is recorded as `incomplete`, and the
result says so.

While the service does not answer (10 s grace), nothing is confirmed: no pass is shown as current,
nothing is approved or set up, and no room opens for a project that has an approved check. A run is
given up after 60 s without an answer and records nothing, so the work stays pending. At most 16 runs
wait in the service for a place; one more is refused (503) and stays pending too.

## Failure detection (CC-016)

| variable | read by | meaning |
|---|---|---|
| `COCURRENT_RELEASE_ID` | `pilot-serve-cli.js` | optional deployment or release id, put in every log line and in `cocurrent_build_info`. 1-128 characters of letters, digits and `._:+@-`, starting with a letter or digit; anything else exits 2. Unset reads `unset`. |
| `COCURRENT_OPERATOR_PORT` | `pilot-serve-cli.js` | optional port of the OPERATOR listener, which alone serves `GET /metrics` and the detailed `GET /readyz`. Unset: no operator listener (no metrics). An integer in 1–65535 other than `COCURRENT_PILOT_PORT`; anything else exits 2. Never publish or proxy it. |
| `COCURRENT_OPERATOR_HOST` | `pilot-serve-cli.js` | operator listener bind address: `127.0.0.1` (the default) or exactly `0.0.0.0`, for a scraper in another container on a private network; anything else exits 2. |
| `COCURRENT_PROBE_ORIGIN` | `probe-cli.js` | **required.** The server's public origin: `https`, or `http` only on loopback (`127.0.0.1`, `[::1]`, `localhost`), with no credentials, path or query; anything else exits 2. |
| `COCURRENT_PROBE_CREDENTIAL_FILE` | `probe-cli.js` | **required.** Absolute path to a regular file readable by its owner only (`chmod 600`; not a link) holding a SYNTHETIC tenant's paired device credential. Anything else, unreadable or empty exits 2; the path and the credential are never printed. |

## Approved-verification demo (`/demo/*`)

Only `demo-cli.js` and the demo tooling read these. See
[../demo/README.md](../demo/README.md) for the preparation and approval steps
they depend on.

| variable | meaning |
|---|---|
| `COCURRENT_DEMO_CONFIG` | absolute path to the trusted bootstrap naming an approved graph, ref and profile with recorded digests |
| `COCURRENT_DEMO_TOKEN_FILE` | private file holding the demo bearer token |
| `COCURRENT_DEMO_BASE_URL` | origin the demo client calls |
| `COCURRENT_DEMO_SESSION_ID` / `COCURRENT_DEMO_TASK_ID` | which prepared session and task a client is bound to |
| `COCURRENT_DEMO_TIMEOUT_MS` | demo client request timeout |

Do not create a demo config or an approval record to make something testable.
Both encode a human approval decision, and inventing one fabricates approval
state.

## Local connector (`cocurrent-pilot`)

Read by the connector on the employee's machine. None of them are set by the
server.

| variable | default | meaning |
|---|---|---|
| `COCURRENT_PILOT_ORIGIN` | `http://127.0.0.1:14317` | server origin, when `--origin` is not passed |
| `COCURRENT_PILOT_HOME` | `~/.config/cocurrent/pilot` | relocates the whole binding and credential store; exists so tests and a second participant can run side by side |
| `COCURRENT_PILOT_WORKSPACE` | `process.cwd()` | workspace the MCP server is bound to; written at install time |
| `COCURRENT_PILOT_NO_BROWSER` | `0` | `1` suppresses the browser opener, as does `--no-browser`. Use it for headless and automated runs. |

The device credential and the pairing poll secret are stored by the connector at
mode `0600` and are never printed, never sent to the browser and never shown to
a model.

## Tests

| variable | meaning |
|---|---|
| `COCURRENT_TEST_DATABASE_URL` | dedicated, **empty** database for the server integration suites. They apply migrations and reset schema, so never point it at a database you care about. Without it the integration project reports the missing prerequisite instead of passing. |
