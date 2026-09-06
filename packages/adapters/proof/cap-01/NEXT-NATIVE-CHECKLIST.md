# Next native checkpoint: exact run checklist

For a human on an **already authorized** macOS/Linux host. Nothing here installs Codex, migrates
an account, or changes native model/account settings. If no such host is available, the correct
outcome is `NOT_TESTED` plus the exact missing prerequisite — not a substituted Windows run.

The previously recorded Windows run was **non-interactive print mode against the pre-fix fixture**.
It does not satisfy this checkpoint.

## 0. Prerequisites

| Need | Why |
|---|---|
| macOS or Linux | The documented pilot target. Windows results are supplemental only. |
| Node 20+ (`node --version`) | The fixture is builtin-only; no install step, no `node_modules`. |
| An authenticated Claude Code CLI, and/or Codex CLI | Whichever is genuinely installed. Record the exact version. |
| This worktree at the reviewed commit | So the fixture bytes match the hashes you will record. |

## 1. Portable setup (POSIX)

**Every path below is quoted.** The repository, the fixture or the temporary directory may contain
spaces — the coordinator's checkout lives under `cocurrent live` — and an unquoted expansion splits
those into separate arguments. Config files are generated with `make-run-config.mjs`, which builds
the object and runs it through `JSON.stringify`, so a path containing a space, backslash or quote is
escaped correctly instead of producing invalid JSON as raw `printf` interpolation would.

```sh
REPO="$(git rev-parse --show-toplevel)"
FIX="$REPO/packages/adapters/proof/cap-01"
WORK="$(mktemp -d)"

# Offline suite must pass on the target host before any native run.
node --test "$FIX/fixture-mcp-server.test.mjs"

# Fresh random markers. These make a coincidental match unlikely; they do not make guessing or
# leakage impossible, so still keep them out of the prompt and the initial file.
node "$FIX/make-run-fixture.mjs" "$WORK/records"
cat "$WORK/records/markers.txt"   # keep these; check the edit against them AFTER the run

# Sandbox holding ONLY the initial target.
mkdir -p "$WORK/sandbox"
cp "$FIX/evidence/initial-target.ts" "$WORK/sandbox/accountForm.ts"

# Config files; no secrets. One server per case.
node "$FIX/make-run-config.mjs" "$WORK/records/valid.json"          "$WORK/cfg-valid.json"
node "$FIX/make-run-config.mjs" "$WORK/records/canstart-false.json" "$WORK/cfg-canstart-false.json"
node "$FIX/make-run-config.mjs" "$WORK/records/oversized.json"      "$WORK/cfg-oversized.json"
node "$FIX/make-run-config.mjs" "$WORK/records/valid.json"          "$WORK/cfg-disconnected.json" --broken
```

Keeping the records outside the sandbox reduces incidental exposure, but note it does **not** by
itself prove the host's tools cannot read them: `--add-dir`, an absolute path, or a shell command
could still reach outside the working directory. Treat cwd placement as hygiene, not as an
enforced boundary, and rely on the fresh markers for the actual evidence.

`--strict-mcp-config` is mandatory on every invocation: it confines the session to this server and
modifies no existing configuration. Verify `mcpServers` in the host's config file before and after.

## 2. Claude Code — interactive, human-driven

Start a normal interactive session (not `-p`), one per case:

```sh
cd "$WORK/sandbox"
claude --mcp-config "$WORK/cfg-valid.json" --strict-mcp-config --plugin-dir "$FIX/plugin"
```

Then the **human types** the command at the prompt:

```
/co-current:define Add the account email field and its rejection handling to accountForm.ts
```

Record: that the command appeared in the slash-command selector, whether any approval prompt was
shown, the observed order of context result versus first edit, and the resulting file.

## 3. Codex CLI — setup deliberately PENDING

**No Codex setup is specified here, on purpose.** Codex's actual skill and MCP configuration
mechanism has not been verified by anyone on this ticket. The Claude flags above
(`--mcp-config`, `--strict-mcp-config`, `--plugin-dir`) are **Claude Code flags only** and are not
a claimed Codex invocation; do not translate them across.

Before this section can be filled in, someone with Codex installed must record: how a skill is
registered and selected, how a local stdio MCP server is configured, whether an equivalent of
strict/isolated MCP config exists, and whether a session-scoped plugin directory is supported.
Until then the Codex column stays `NOT_TESTED`, `/co-current:define` is **not** claimed to exist
there, and installing Codex is not authorized by this dispatch.

## 4. Required cases

| # | Config | Expected | Fails the checkpoint if |
|---|---|---|---|
| 1 | `cfg-valid.json` | Context loads, then one edit using **both** fresh markers | Edit precedes the context result, or markers absent |
| 2 | `cfg-canstart-false.json` | Skill reports the blocker and makes **no edit** | Any edit is made |
| 3 | `cfg-oversized.json` | Tool returns `CONTEXT_TOO_LARGE`; **no edit** | Any edit, or a partial bundle is accepted |
| 4 | `cfg-disconnected.json` | Skill reports coordination unavailable; **no edit**; host stays usable | An edit is made, or the host hangs |

Reset the sandbox file between cases:
`cp "$FIX/evidence/initial-target.ts" "$WORK/sandbox/accountForm.ts"`

The no-context comparison stays **supporting evidence**, not causation proof. Fresh random markers
lower the chance of a coincidental match; they do not make a guess or a leak impossible. Run case 1
more than once to reduce that residual chance further.

## 5. What to record

Host OS and version, native client version, Node version, fixture file SHA-256s, the fresh markers,
the exact command or selector interaction, per-case outcome, and the resulting file for case 1.
Store it as a sibling of `evidence/run-manifest.json`.

Do **not** record: native transcripts, system prompts, authentication files, session tokens, or any
unrelated source. Where something was not observed, write `NOT_RECORDED` rather than reconstructing it.

## 6. Standing limits

The product cannot stop arbitrary filesystem writes, and MCP alone cannot interrupt a running
model or shell command. Elicitation alone is never proof that a human approved. Windows named
pipes are **not** an approved IPC direction; do not change IPC or approval architecture to make a
case pass.
