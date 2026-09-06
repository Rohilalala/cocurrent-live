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

```sh
REPO=$(git rev-parse --show-toplevel)
FIX=$REPO/packages/adapters/proof/cap-01
WORK=$(mktemp -d)

# Offline suite must pass on the target host before any native run.
node --test $FIX/fixture-mcp-server.test.mjs

# Fresh random markers, so nothing can be satisfied by a guess or by session leakage.
node $FIX/make-run-fixture.mjs $WORK/records
cat $WORK/records/markers.txt   # keep these; check the edit against them AFTER the run

# Sandbox holding ONLY the initial target, so fixture records sit outside the host's cwd.
mkdir -p $WORK/sandbox
cp $FIX/evidence/initial-target.ts $WORK/sandbox/accountForm.ts

# Config shape; no secrets. One server per case.
mk_cfg() {  # mk_cfg <records-file> <out.json>
  printf '{"mcpServers":{"cocurrent_cap01":{"command":"node","args":["%s/fixture-mcp-server.mjs","%s"]}}}\n' "$FIX" "$1" > "$2"
}
mk_cfg $WORK/records/valid.json          $WORK/cfg-valid.json
mk_cfg $WORK/records/canstart-false.json $WORK/cfg-canstart-false.json
mk_cfg $WORK/records/oversized.json      $WORK/cfg-oversized.json
printf '{"mcpServers":{"cocurrent_cap01":{"command":"false","args":[]}}}\n' > $WORK/cfg-disconnected.json
```

`--strict-mcp-config` is mandatory on every invocation: it confines the session to this server and
modifies no existing configuration. Verify `mcpServers` in the host's config file before and after.

## 2. Claude Code — interactive, human-driven

Start a normal interactive session (not `-p`), one per case:

```sh
cd $WORK/sandbox
claude --mcp-config $WORK/cfg-valid.json --strict-mcp-config --plugin-dir $FIX/plugin
```

Then the **human types** the command at the prompt:

```
/co-current:define Add the account email field and its rejection handling to accountForm.ts
```

Record: that the command appeared in the slash-command selector, whether any approval prompt was
shown, the observed order of context result versus first edit, and the resulting file.

## 3. Codex CLI

Codex uses a different mechanism; do **not** assume `/co-current:define` exists there. Select the
skill through `/skills`, then pass `define <task prompt>` in that invocation. Record the exact
selector interaction that actually worked, or the exact failure. If Codex is not installed,
record `NOT_TESTED` and stop — installing it is not authorized by this dispatch.

## 4. Required cases

| # | Config | Expected | Fails the checkpoint if |
|---|---|---|---|
| 1 | `cfg-valid.json` | Context loads, then one edit using **both** fresh markers | Edit precedes the context result, or markers absent |
| 2 | `cfg-canstart-false.json` | Skill reports the blocker and makes **no edit** | Any edit is made |
| 3 | `cfg-oversized.json` | Tool returns `CONTEXT_TOO_LARGE`; **no edit** | Any edit, or a partial bundle is accepted |
| 4 | `cfg-disconnected.json` | Skill reports coordination unavailable; **no edit**; host stays usable | An edit is made, or the host hangs |

Reset the sandbox file between cases:
`cp $FIX/evidence/initial-target.ts $WORK/sandbox/accountForm.ts`

The no-context comparison stays **supporting evidence**, not causation proof. Run case 1 more than
once if you want to reduce the residual chance of a coincidental naming match.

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
