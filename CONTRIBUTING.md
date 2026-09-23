# Development and testing

## Toolchain

Exact versions, pinned by the repository and enforced by pnpm:

| tool | version | pinned by |
|---|---|---|
| Node.js | 24.20.0 | `.node-version`, `engines.node` (`>=24.20.0 <25`) |
| pnpm | 10.11.0 | `packageManager` |
| TypeScript | 5.9.3 | root devDependency |
| Vitest | 5.0.0 | root devDependency |
| PostgreSQL | 16 | integration suites and the pilot server |

Pin Node for the whole session and print the version as the first line of any
evidence run — a newer `node` on `PATH` silently produces results that are not
evidence, and only `pnpm` catches it (`ERR_PNPM_UNSUPPORTED_ENGINE`):

```sh
export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
node --version    # must print v24.20.0
```

## Build

From the repository root:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

## Test

Unit suites need no database. Measured on a clean checkout at Node 24.20.0:

```sh
corepack pnpm --filter @cocurrent/contracts test    # 364 tests
corepack pnpm --filter @cocurrent/server    test    # 145 tests
corepack pnpm --filter @cocurrent/adapters  test    # 165 tests
corepack pnpm --filter @cocurrent/context   test    # 106 tests
corepack pnpm --filter @cocurrent/analysis  test    # 167 tests
```

The company dashboard (`apps/dashboard`) is a workspace package, so the
recursive `test`, `typecheck` and `build` above include it:

```sh
corepack pnpm --filter @cocurrent/dashboard test
corepack pnpm --filter @cocurrent/dashboard build   # -> apps/dashboard/dist
```

The server integration suite needs a **dedicated, empty** PostgreSQL database.
It applies migrations and resets schema, so never point it at one you care
about. Without the variable it reports the missing prerequisite instead of
passing:

```sh
COCURRENT_TEST_DATABASE_URL=postgresql://<user>:<password>@127.0.0.1:<port>/<empty-db> \
  corepack pnpm --filter @cocurrent/server test:integration    # 157 tests, 7 files
```

Do not reuse an integration database for a running server. Those suites apply
and then remove a synthetic `0006_appended.sql`, leaving a ledger row the real
migrator correctly refuses as non-append-only.

## Lint and format

```sh
corepack pnpm lint            # oxlint --deny-warnings; exits 0
corepack pnpm format:check    # FAILS on 108 files
```

`format:check` failing on 108 files is a **pre-existing repository condition**,
present at the integration baseline `4458182` and unrelated to any recent
change. Do not reformat those files as a side effect of unrelated work — a
formatting sweep is its own change, made deliberately.

## Planning checks

```sh
python3 scripts/validate_pack.py
python3 scripts/simulate_graph.py
git diff --check
```

Full JSON Schema validation needs a local virtual environment; see
[docs/ENGINEERING.md](docs/ENGINEERING.md). Known defect: `validate_pack.py`
requires an `AGENTS.md` in every non-dot top-level directory and therefore
reports `Missing top-level guide node_modules` on any checkout where
`pnpm install` has run. `node_modules` is gitignored and is not a project
directory.

## Known gaps

* **`@cocurrent/runner`'s test suite is not portable.**
  `apps/runner/src/demo-runner.test.mjs` reads a check profile, a trusted
  preparation manifest and a container root from **absolute paths outside the
  repository**, under `handoff/` and `.cocurrent-local/` — neither of which is
  tracked. It passes only on the machine where those coordinator-prepared
  inputs happen to exist, so `corepack pnpm -r test` is not reproducible on a
  fresh clone. Run the per-package commands above instead.
* `pnpm format:check` — see above.

## Running the product

Bringing up the API, dashboard, first admin, a paired device and an ordinary
`claude` session is in the
[quickstart](docs/demo-platform/RUNBOOK.md). Configuration comes from the
process environment only; the complete list is in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Conventions

* Read the `AGENTS.md` in a directory before changing code in it.
* Shared contracts live in `packages/contracts`. Import the types; do not
  restate a rule that the contract already encodes, and do not add a second
  runtime validator — call the route that runs the existing one.
* Evidence documents record what was measured, with the commands and the
  runtime. Do not edit an old report to make it agree with a newer result;
  write a new one and say what superseded what.
* No credential, password or device token belongs in a file, a log, a commit
  message or a report — including in this repository's own examples.

## Licensing

**The owner has selected no open-source license.** Every package is marked
`private` and nothing is published to npm. Licensing must be chosen before this
is represented as an open-source project. Avoid copying third-party
implementation code without verifying its license; use dependencies through
their normal package distribution.
