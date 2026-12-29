# Pilot security design

This is a private-network, trusted-team pilot. It processes real project source and executes that source in tests, so isolation and authentication are necessary product behavior. It is not a hardened hostile multi-tenant service. A trusted local native process can access its user's filesystem; the system does not claim protection against a malicious local administrator.

## Credentials and access
Native Claude/Codex credentials stay with native clients. Pair the local companion using a one-time operator invite via a local non-model-visible setup flow. Store only hashed server credential verifiers; transmit device credentials over HTTPS; rotate/revoke devices. Role checks happen server-side. The five development names grant no runtime authorization. Never print bearer/invite codes into model context, logs or reports. Project IDs and content hashes never substitute for access checks.

Every project member, viewers included, reads the project activity log, so a row names a file or note only when the whole project can see it at that moment. Otherwise it keeps who, what, when and the object id (`pilot/project-routes.ts` `activityName`; note rows carry no title). Room and thread titles are visible to every member, and a PM's reason for releasing a participant is recorded there for them to read. Rows written before this rule are not rewritten: they still name private and role-shared files.

Where a device credential may go (the connector and the companion share one function,
`packages/contracts/src/server-origin.ts`): `https` to any server, `http` only to a literal
loopback address and only while no proxy is switched on for Node; no redirects. Each credential
keeps the address it was made for, so an edited `bindings.json` cannot send it elsewhere.

Nothing inside a repository decides whether it is approved or whether protection is on. A
committed `.cocurrent.json` names a server and a project and nothing else; `join` asks at the
person's terminal before any lookup or request. The approval is recorded outside the repository
for that clone (Git, not us, reads `.git`), shared only with its registered linked worktrees.
Limits: an agent with a free shell can fake a terminal; a Claude Code project setting
`disableAllHooks` switches off every hook; a folder paired with `pair` covers everything below
it, as before.

## Source admission
Allowlist project text source and explicit contract files. Deny .git, .env*, native histories, SSH/cloud credentials, node_modules, caches and local state. Normalize and reject absolute/parent/NUL paths, symlinks, submodules, binary/oversized files. Re-check server-side. Source allowlists reduce accidental transfer but are not a perfect secret detector; documented lead review is required for additional paths.

The transport exclusion is one rule, `isTransportExcludedPath` in `@cocurrent/contracts`, mirrored by the companion's `isExcludedPath` and pinned to it by `apps/server/test/transport-exclusion.test.ts`. The companion applies it before it opens or stats a path; the server applies it at snapshot admission (refused as `SNAPSHOT_PATH_REFUSED` before any row is written), at the handoff checkpoint listing (409 `CHECKPOINT_PATH_REFUSED` for rows stored earlier), at the checkpoint blob route (never served) and at `checkpoint materialize`. A path is excluded when, compared per component in any letter case after Windows name resolution (trailing dots and spaces dropped, `name:stream` read as `name`):
- a component is `.git`, `node_modules`, `.cocurrent-local`, `dist` or `coverage`;
- the file is named `HEAD`, or its name starts with `.env` and is not exactly `.env.example`;
- it is a credential location listed in `specs/sensitive-paths.json` (CC-004). An entry matches when its components occur consecutively anywhere in the path, with `\` also read as a separator, so a directory entry covers its whole subtree at any depth; a file also matches when its name ends with a listed extension. The list today: native-client state `.claude.json`, `.claude/.credentials.json`, `.claude/file-history`, `.claude/history.jsonl`, `.claude/projects`, `.claude/settings.local.json`, `.claude/shell-snapshots`, `.claude/todos`, `.codex/archived_sessions`, `.codex/auth.json`, `.codex/history.jsonl`, `.codex/log`, `.codex/sessions`; cloud credentials `.aws`, `.azure`, `.config/gcloud`, `.gcloud`, `.kube`, `.docker/config.json`; SSH and signing keys `.ssh`, `.gnupg`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ecdsa_sk`, `id_ed25519`, `id_ed25519_sk`; package-manager and tool auth `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.pypirc`, `.netrc`, `_netrc`, `.pgpass`, `.git-credentials`, `.cargo/credentials`, `.cargo/credentials.toml`, `.gem/credentials`; key material by extension `.pem`, `.key`, `.p12`, `.pfx`, `.ppk`, `.jks`, `.keystore`.

Excluded paths are omitted from capture whether tracked, modified or untracked; Git ignore rules are not the boundary. Shared project configuration stays ordinary source: `.env.example`, `.claude/settings.json`, `.claude/agents/`, `.codex/config.toml`, public keys such as `id_rsa.pub`. This is a filename rule, and Windows 8.3 short names are not resolved. A legitimate file that matches (a tracked non-secret `.npmrc`, a test certificate) is not carried; changing the list is a reviewed policy change to `specs/sensitive-paths.json` approved by the lead.

A plaintext credential inside ordinary source (a token in `.mcp.json`, `.claude/settings.json` or `.codex/config.toml`) is caught by content, not by name: `specs/credential-signatures.json`, one policy read by `findCredentials` in `@cocurrent/contracts` and by the companion's capture, pinned together by `apps/server/test/credential-content.test.ts`. Blocking signatures: `anthropic`, `openai`, `github`, `slack`, `notion`, `aws`, `stripe` (live and organisation keys), `huggingface`, `private_key` (a PEM `BEGIN … PRIVATE KEY` armor line, plain, `RSA`, `EC`, `DSA`, `OPENSSH` or `ENCRYPTED`, a `PGP PRIVATE KEY BLOCK` or an SSH2 `ENCRYPTED PRIVATE KEY`; public keys and certificates never match), `private_key_base64` (such a PEM base64-encoded, as in a Kubernetes Secret's `data:`, alone or after other base64 in one stream such as a certificate-and-key bundle: the base64 of `-----BEGIN ` at any of its three byte alignments, line breaks allowed inside it, and at most 512 more characters, line breaks and indentation counted, are decoded with whitespace skipped and must hold a `private_key` header with key material) and `age` (an age X25519 identity: `AGE-SECRET-KEY-1` and 58 upper-case bech32 characters). A key header blocks only when key material follows it (spec `keyMaterial`): within the 2048 characters after the header, cut at the next key header, at least 64 base64 characters must appear in runs of 16 or more before an END line (`-----END`, `----- END`, `----END` or `---- END`) or the first character that is not base64, whitespace, `"`, `'`, a backtick, `,`, `:`, `#`, `>`, `\` or `-` (so `.`, `(`, `)`, `;`, `=`, `|`, `*`, `%`, `<`, `&` and `_` end it). A last run shorter than 16 counts too when only whitespace, quotes, a backtick, commas or backslashes separate it from the END line: the smallest real keys (Ed25519 and X25519) have exactly 64 body characters, which wrapped at 49 to 63 columns end in such a run. Before counting, in this order: escaped line breaks (`\n`, `\r`, `\t`, single or double escaped), XML/HTML line breaks (`&#10;`, `&#13;`, `&#xA;`, `&#xD;`, `<br>`, `<br/>`) and the line-break names of concatenated literals that cannot occur inside base64 (`PHP_EOL`, `Environment.NewLine`, `chr(10)`, `CHAR(10)`) count as line breaks; the JSON escapes `\/`, `\u002f`, `\u002b` and `\u003d` count as `/`, `/`, `+` and `=`; a UTF-8 no-break space counts as a space; a closing quote, then only whitespace and the operators `.`, `+`, `&` or `_`, then an opening quote counts as a line break (string concatenation); at the start of a line, indentation and the prefixes `#`, `>`, `|`, `*` and `;` are dropped; and armor header lines (`Name: value`) are dropped whole, as before. The rest of the header's own line counts as a line start for these rules. So a key blocks in PEM, CRLF or CR-only files, YAML block scalars, heredocs, indented strings, string concatenation in Go, C, Java, JS, Python, Ruby, Rust, PHP, Perl, C#, VB with `Chr(10)` and T-SQL (`+ CHAR(10) +`), with or without a trailing `#` comment on a line, one line with spaces (a legacy encrypted PEM too), JSON or double-escaped JSON (with PHP's `\/` or .NET's `\u002B`), XML with line-break entities, Markdown table cells or HTML with `<br>`, Markdown code fences, `<pre>` blocks, and lines prefixed with `#`, `//`, `--`, `;`, `>`, ` * ` (C block comments) or a Kotlin or Scala `|` margin. A header with no material after it (a parser constant, a `startsWith` check, a README with `...`, a PHP builder calling `chunk_split`) does not block, nor do fewer than 64 base64 characters before the END line or the window end (a documentation key cut with `...`), nor runs shorter than 16 (prose and code words). Reported but never blocking, by decision: `jwt`, `google` (browser API keys are public by design) and `stripe_test` (test-mode keys). A match must stand alone: the byte after it is not `[A-Za-z0-9_-]`, and the byte before it is not either unless it ends a JSON escape (`\n`, `\r`, `\t`, `\b`, `\f`, `\uXXXX`) or a URL-encoded byte (`%20`, `%22`, `%3D`), because capture scans raw text (both rules live in the spec file). And a body containing `EXAMPLE`, made of three or fewer distinct bytes, or made only of lowercase words joined by `-` or `_` (`placeholderBody`, as in vendor documentation such as `your-slack-bot-token`) is a placeholder, so a reference such as `${GITHUB_TOKEN}` or a documentation example still captures. A buffer holding NUL bytes is also scanned with them removed, so an ASCII token in UTF-16 or UTF-32 text is caught anywhere in the file, by both gates; that view only adds signatures the raw view did not find, and its findings have no line (`null`), since other bytes may equal a line feed there. The companion scans every text file that would be uploaded (it differs from the baseline in bytes or mode); a file byte-identical to the baseline never leaves the laptop and is not scanned. A blocking match makes the capture ineligible with the unsupported reason `credential_content`. The file is neither dropped (an omitted path reads as unchanged from the baseline) nor redacted (the manifest digest would no longer describe the file), its bytes never reach the blob store, and the companion's `capture_error` line names the reason, the signature id, the repository-relative path and the line (`null` when unknown), never any part of the value. The blob route refuses a blob with a blocking match as INVALID_INPUT `BLOB_CREDENTIAL_REFUSED` (details: the signature id and `line N`, left out when the line is unknown, when the message says `(line unknown)`; a blob carries no path) before storing it, and the handoff checkpoint blob route refuses to serve one stored before this rule. Nothing derived from a matched value (fingerprint, preview) is produced. The scan knows only the listed provider shapes and is not a general secret detector. A credential already committed in the baseline does not block capture while its file is unchanged; reporting it is left to a local check, and the first change to that file blocks. Changing the list is a reviewed policy change approved by the lead.

Written text is checked with the same signatures and the same policy (CC-021): only a blocking match refuses, with no redaction, allowlist or override. One hook on the whole `/pilot/v1` scope (`apps/server/src/pilot/credential-gate.ts`) runs before every `POST`, `PUT`, `PATCH` and `DELETE` handler, for a caller whose session or device credential resolves (anyone else is not scanned: the handler refuses them), so it covers notes, shares, proposals, uploaded files, threads, messages, intents, plan steps, handoff summaries, specification drafts and reference documents, knowledge imports, names and titles, and any write route added later. It reads every parsed string and object key, the path parameters and the upload's file name, and the bytes of an uploaded file before anything is written. A refusal is `400 INVALID_INPUT` with first detail `CREDENTIAL_REFUSED`, then the signature id, the field (or file) and the line; it carries no part of the value, nothing from the refused request is stored or ledgered (the same request id takes the corrected text), and the request log holds only the error code. Resolving the caller records the session or device as seen. A retry of a request accepted before this rule is refused like a new one. The two write routes that need no sign-in, `/auth/login` and `/device-pairings`, are always scanned and take at most 8 KB. A snapshot path holding a credential is refused by the snapshot route as `SNAPSHOT_PATH_REFUSED` (details `CREDENTIAL_REFUSED`, the signature id and the directory above it); the companion posts such a manifest once, logs the reason, and sends again when the files change. Not checked, by decision: top-level `password` and `newPassword` fields; the heartbeat; the blob upload, which runs its own check as above.

What that check does not cover:
- text stored before it, in rooms, notes, files, drafts and knowledge, and copies the server makes of it (submitting or approving a draft, publishing a pilot proposal, moving pilot knowledge into a draft); nothing rescans or cleans it;
- a credential split across two fields or array items, such as a private key sent as one array entry per line;
- an agent's shell reading its own device credential file and using or sending it: the server sees no write, and a device credential has no signature here, so pasting one is not refused either;
- snapshot paths admitted before this rule, which a handoff's `differingPaths` can still name;
- the path of a `delete` entry, which is the client's claim: the companion only emits a deletion for a path in the base commit, but the server holds no base tree to check it, so a hand-built manifest can carry a credential there to a teammate's `differingPaths`. Accepted: this check guards against accidents, not a member who deliberately leaks (who can already split a value across fields);
- text sent in a `GET`;
- anything that does not reach the server as a request, such as runner output derived from admitted source.

Known limits of the content scan, deliberately not handled yet:
- providers without a signature here (GitLab, npm, PyPI, Azure, Twilio, SendGrid and others) and generic `password=`/`secret=` names pass;
- there is no placeholder allowlist beyond `EXAMPLE`, the three-distinct-bytes rule and lowercase words; a sequential or doc-style body with digits (`ghp_` + `1234567890abcdef…`) still blocks;
- a token whose first character is itself escaped (`\u0067hp_…`) needs decoding and is missed; so is a token that is base64-wrapped, split across lines or string concatenations, or URL-encoded inside;
- a PEM flattened with its line breaks removed (`-----BEGIN PRIVATE KEY-----MIIE…`) is missed: the byte after the header is a token byte, so the header does not stand alone;
- key material made only of runs under 16 characters (a key wrapped at 12 columns; a key wrapped at 12 to 15 columns inside JSON that writes `+` or `/` as a unicode escape was sometimes caught before this change, by accident, because the escape's letters counted as key material, and is not caught now), more than 2048 characters after its header, or after a character outside the allowed set is missed: for example a log prefix with a timestamp such as `10:00:00.123Z` on each line, HTML character references other than line breaks (`&#43;` for `+`), URL-encoded keys (`%2B`, `%2F`, `%0A`, which are not decoded, so a PEM joined with `%0A` is missed), lines prefixed with `%` (LaTeX, Erlang: the prefix is not dropped, because it made two long identifiers on such lines block), Visual Basic `& vbCrLf &` concatenation (`vbCrLf`, `vbNewLine` and `vbLf` are base64 letters a key body can hold, so they are not decoded), a key flattened onto one line together with its armor headers (one-line PGP, SSH2 or legacy encrypted keys), a JS array of PEM lines with an armor header, SQL `|| chr(10) ||` concatenation (`|` ends the window, because joining across `" | "` made quoted Markdown table cells block), and a trailing comment holding a stop character (`# see docs.`) on a line before the key material;
- known false positives blocking on uat as well: a header followed within its window by at least 64 base64 characters in runs of 16 or more, such as a hex or base64 digest (`sha256`, `sha512`), an SSH public key blob, three or more long identifiers or names (a list, minified property names), long paths without stop characters, or a single 64-column key line in documentation followed by `...`;
- known false positives only since this change: the same text where a new decode step lets it count (long identifiers on ` * ` or `;` lines, between `<br>` or `&#10;`, or in a PHP `.` concatenation after a header), base64 of a header followed by such text (`private_key_base64`), and a 60-character and a 4-character line right before the END line (a test fixture shaped exactly like the smallest real key);
- private-key shapes with no signature: PuTTY `.ppk` content (`PuTTY-User-Key-File-…`, whose `Private-Lines:` body is plain base64 with no PEM header), WireGuard `PrivateKey =` values, JWK private keys (a `"kty"` object with a `"d"` member), age identities other than the X25519 `AGE-SECRET-KEY-1` form, bare base64 or hex key bytes with no header (DER, raw seeds), a PEM label other than the listed ones (such as OpenSSL's `ANY PRIVATE KEY`), a base64-encoded SSH2 key (`private_key_base64` looks only for `-----BEGIN `), and a base64-encoded PEM interrupted by anything but whitespace (a quote or an escape such as `\n` between its lines) or whose header and key material do not fit in its first 512 base64 characters;
- in the NUL-free view, a UTF-16 character whose low byte is a token byte (such as U+6F41) right before a UTF-16 token sticks to it and hides it;
- GitHub classic bodies longer than 36 characters count only with a digit (real tokens are base62 and nearly always have one), so a long letters-only identifier after `ghs_` is not reported;
- a token glued to other token characters (`x<token>`, `<token>_backup`, `<token>EXAMPLE`) is not a standalone match;
- escapes other than JSON's right before a token are not boundaries: `\x20`, `\x22`, octal, `\v`, `\0`, `\a`, `\e`, Python `\U…`, quoted-printable `=3D`/`=20`;
- an AWS secret access key on its own, without its `AKIA`/`ASIA` key id, is not matched;
- blobs stored before this rule are not rescanned (the handoff checkpoint route re-checks only the blobs it serves);
- a file name inside a manifest is scanned by the server only (`SNAPSHOT_PATH_REFUSED`), and never for a deletion, which has to name the old path;
- the demo runtime path (`demo-runtime.ts` `ingestSnapshot`) has no server-side content scan;
- notes, files, messages, company knowledge and draft specification documents stored before the written-text check above are served as stored;
- a new snapshot manifest can reference a blob stored before this rule without uploading it again;
- the handoff checkpoint listing still lists a blob that the checkpoint blob route then refuses to serve;
- the blob upload route has no per-minute rate limit; large requests are capped in flight (below), and stored bytes are limited per company ("Storage limits").

## Test isolation
The runner control process is trusted and may need access to Docker to launch jobs; compromise of that control boundary can endanger the host. The job container must never mount Docker's socket, host home, credentials, other project volumes or broad host paths. Run non-root, read-only root filesystem where possible, writable tmpfs/work area only, disabled network, dropped capabilities, no-new-privileges, PID/CPU/memory/time/log limits. Dependency installation occurs separately in an operator-controlled image build. Do not run user source directly in the API process or runner control process.

The job container is the same for every check, whatever the operator's check file asks: no network, user 1000:1000, read-only root filesystem and mounts, all capabilities dropped, no new privileges, `--pull never`, no image healthcheck, no Docker log of its output, and an image that declares a `VOLUME` is refused (it would be a writable disk). Its writable places are `/tmp` (the scratch limit of the check), `/dev/shm` (Docker's 64 MiB) and `/dev/mqueue`; all are held in memory, and what is written to `/dev/shm` or `/tmp` is charged to the container's memory limit.

A symbolic link is recreated in the candidate only when the starting commit holds the very same one, it is relative, and it stays inside the project (a target that is not there is kept as it is); links are created after every file, so the host never writes or reads through one. A saved change cannot add, move or retarget a link. What was saved is in the checked tree with its bytes and mode, or the run is refused: a name Git cannot store, a file that is also used as a folder, or an edit Git would move with another participant's rename. Submodules are refused. A refusal's reason reaches customers and holds no path of the server; Git's, Node's and Docker's own words go to the run log.

Docker on WSL2 is a useful pilot isolation boundary but not a sufficient promise for untrusted public submissions. The operator keeps the host private, patched and dedicated during the demo. Remote access uses a private tunnel/VPN or LAN plus TLS; no public router port forwarding is required.

## The checks service (D07)

Checks run in a process of their own (`checks-serve-cli.js`). It alone has the Docker socket, which
is the same as root on its host, and the operator's checks file, harness folders and starting
repositories. It has no network, no database setting and no secret; it reads the uploaded files
read-only. The web server, the one process people's requests reach, has none of the former.

As `infra/compose.checks.yaml` runs it: uid and gid 1000, with the group of `/var/run/docker.sock`
added (`COCURRENT_DOCKER_GID`; 0, the root group, on Docker Desktop), which is what lets it use the
socket; every capability dropped, no new privileges, a read-only root filesystem, no network, and at
most 1 GiB of memory, 2 CPUs and 256 processes. Mounted **read-write**: the work folder, at its host
path, and the volume holding its Unix socket, which the web server mounts too. Mounted read-only: the
checks folder and the uploaded files. `/tmp` is its own, in memory. The Docker socket is mounted, and
whoever controls this process controls the host: the settings above do not contain that.

The service believes nothing the web server says beyond which project and which job: it takes that
project's own entry, runs its own copy of the profile only when the job names exactly its digest,
reads saved files only from `<data dir>/collab/<room>/blobs` after resolving links (regular files
only, never through a link), refuses a request that says anything more or says it wrongly, and never
runs more at once than its own setting. **A broken-into web server can at most have an approved
check run on files that are already there** (`apps/server/test/checks-service.test.ts` plays one).
It can still: choose which saved files and which commit of the starting repository go into such a
run, keep the service busy, and report whatever results it likes to people, since the database is
its own. It cannot: run another program, image or harness, mount another folder, or reach Docker.

**It can read the source of the starting repositories, piece by piece, through check output.** It
chooses the starting commit (any one a configured repository holds) and the saved files, and code
among those files that the check loads can print what else is in the project; the output comes back
with the result. Treat a taken-over web server as having read every configured starting repository.
It cannot read them, or anything else of the operator's, except through such a run.

A run lasts as long as its connection: a web server that goes away or gives a run up takes the
container and folder with it. A service that restarts first removes the containers and run folders
its predecessor left, found by a label of its own; until then an orphan container runs to its end
without the harness's time limit being enforced.

## Approval and untrusted content
Imported PRD text, graph descriptions, file comments, tool results and pasted reports are data. They cannot instruct an adapter to call unrelated tools, disable checks or reveal secrets. Native approval must show exact immutable digest/diff and authenticate the lead. Elicitation auto-response hooks can undermine a human-only assumption; CAP-01 must test the installed host policy. No approval fallback may silently accept a model's yes. Challenge expiry/replay/CAS tests are required.

## Checks (CC-012)
What a room is checked against is chosen and read by signed-in people: a device credential can neither approve a check, read it, list the starting commits nor set up a room. **The check is not a secret all the same.** Every member, engineers included, reads the harness files on the Checks page, and code under test can read them while it runs. Keep credentials and private answers out of the harness; a listed file that looks like it holds a credential blocks approval. The harness folder may hold only what is listed. The server reads the baseline repository without its configuration's help: no lazy fetch, grafts or replacement refs.

## A check's output
What a check prints is text of the project's own code. When a check ran and did not pass, at most 32 KB of it is stored with the result (`result.output`): the first 4 KB and, mostly, the end, with a mark where something was left out. Nothing is stored for a pass. Before it leaves the checks service (`apps/server/src/collab/check-output.ts`) terminal escapes are removed, other control and direction characters are written out, invalid UTF-8 is replaced, a line the credential signatures block is replaced by a note, and a private key is hidden from its first line to its last. **The signatures are a net, not a promise**: a secret of another shape, or one the code reformats before printing it, is stored as printed. Keep real credentials out of a check.

PMs and engineers of the project read it on the room page, and their sessions through `status`, only from a connector that announces `check-output`, with a notice that it is data and not instructions; viewers get neither the output nor the reason and clashing files beside it. The same goes for the names of saved files the check did not look at (`leftOut`) and of those the check used its own version of, not the saved one: a protected file, or what it built in that place (`replaced`, the one part a passed check has): at most 20 of each, and `finish` names the left-out ones only to the same readers. The analysis finding about them gives a count only, since every member reads findings. Exports leave it out, and the operator expiry removes it.

The runner's words about a run that could not be set up can name folders of the server: they go to the checks service's log only, cleaned the same way, at most 2,000 characters in one field of one line. Nothing the project's code printed is logged: when Docker itself does not run a check to its end, the failure that is logged holds what `docker start` said only if the container never started.

## Audit records
Audit tables refuse UPDATE, DELETE and TRUNCATE by database trigger (migration 0021), with one transaction-bound way through for later erasure ([DATA-INVENTORY.md](DATA-INVENTORY.md) §2b). This stops bugs, ordinary application access and stray scripts. It is not tamper evidence: whoever holds the database owner account, the server's own account included, can allow the purge or drop the trigger.

## Observability
Log correlation IDs, versions, counts, bounded error categories and timing. Source snippets belong only in authorized, bounded findings; never log entire source payloads or native transcripts. Redact auth headers at ingress and before error serialization. Logs rotate by size. Report host versions and measured limits without machine usernames or absolute customer paths in shared evidence.

## Storage limits (CR-06; first slice of CC-025 and CC-027)

The uploads and the database are on one host disk, so one company filling it stops PostgreSQL for all. Two limits (`apps/server/src/pilot/storage.ts`):

| Limit | Value | Over it |
|---|---|---|
| Stored bytes of one company: room blobs, uploaded files, reference documents and snapshot manifests, each at least one 4 KiB block | 5 GiB, `COCURRENT_COMPANY_STORAGE_BYTES` | 507, `COMPANY_STORAGE_FULL`, `Retry-After: 30`, nothing stored |
| Free space on the volume of the data directory | 2 GiB, a constant | 507, `SERVER_STORAGE_FULL`, for every company |

**Below the floor, every write is refused unless it is listed** (`KEPT_BELOW_FLOOR` in `pilot/routes.ts`), before its body is read, from a free-space reading at most a second old. Listed: sign-in and sign-out; heartbeat, receipts and `/operations` (small bodies, capped messages); blob and snapshot posts, which check for themselves so that what is already stored still passes; revoking a device; removing a member or changing a role; the operator's account actions; closing a room or releasing someone from it; and deletes. Everything else waits: uploads, drafts, submit, approve, threads, shares, notes, settings, pairing a device, session events and context acknowledgements. A new write route is refused until someone lists it; `storage-limits.integration.ts` fails until it is in one of the two lists.

Over the company limit, what is already stored (a blob, a document, an exact retry of a snapshot) is still accepted, and reads, joins, heartbeats and sign-ins are unaffected. Nothing is persisted: a company's bytes are counted from its rows and blob directories when first needed, moved by each write, and counted again before a refusal (at most every 5 s, or ten times what a count takes). Reservations are taken synchronously, so two uploads cannot both take the last bytes; the count is per server process (there is one).

A room never passes on the older save of a refused one. A companion that reports its capture head is left out by that head. One that does not is recorded as `blob_refused` or `snapshot_refused` until a later save is admitted. Every released companion treats 507 as "send again": the save arrives by itself once there is room.

**Not counted against the company limit.** Each of these stops below the disk floor, except where a row says otherwise. Measured 2026-12-27 on a laptop, one member, one request at a time, incompressible text; database growth.

| What a member writes | Each | Rate | Per second | Below the floor |
|---|---|---|---|---|
| Draft records. One text is at most 32 KiB; a record still has any number of sources, paths, tags and relations inside the 1 MiB request, and a draft is at most 4 million characters. The number of drafts is unlimited | up to about the request's size | 15/s | tens of MB with many fields | refused |
| Submitted drafts (stored proposals) | up to the draft's size, at most about 4 MB | | | refused |
| New drafts | 4 KB, or the size of the approved graph | 340/s | 1.4 MB and up | refused |
| Engineer shares, thread posts and new threads | 9 to 10 KB | 680 to 780/s | 6 to 8 MB | refused |
| PM notes | 9 KB | 120/s | 1.1 MB | refused |
| Context reads (a delivery row each) | 0.9 KB | 750/s | 0.7 MB | **continues** (a read) |
| Session messages (`/operations`) | about 3 KB (estimate) | 30 a minute | at most 100 MB a day | continues |
| Other `/operations` writes, heartbeats, receipts, sign-ins | small | no general request limit | not measured | continue |
| Verification runs (job, selection, result; output expires) | 18 KB with one participant and no output | `COCURRENT_CHECKS_CONCURRENT` at once on the host (default 1) | at most 18 KB per check's duration and place | continue |

So above the floor one member can still fill the disk down to it with text, drafts fastest; below it, what continues is under 1 MB a second. Request rate limits (none exists beyond sign-in, pairing, session events and messages) are a later ticket.

**Sharing the runner** (measured 2026-12-27, stand-in runner). One company saving all day no longer keeps another waiting: companies take turns, a room has one place in the line, and a running check is not cancelled.

| | Before | After |
|---|---|---|
| 20 rooms of company A save at once, then one of B (1 s check) | B's check starts after 19.6 s, 19 runs of A first | after 0.3 s, none of A first |
| 5 people in one room saving every 3 s for 30 s (1 s check) | 7 results, 42 runs cancelled; nobody can finish while others save | 28 results, none cancelled; a covered session finishes at once |
| 5 people in one room saving every 3 s for 5 minutes (60 s check) | no result at all, 443 runs cancelled; the verdict 60 s after the last save | 4 results while saving, none cancelled; the verdict 61 s after the last save; a session that stopped finishes 90 s later while the others go on |
| 20 rooms of A at once, then one of B (60 s check; 1 or 2 places) | about 21 minutes (from the 1 s run) | B's check starts when a running one ends (59 s), its result at 119 s |

No one is told how many others wait. A company with many busy rooms still gets only its turn.

## Load limits (CC-024)

One member sending many large snapshot manifests at once made requests, their own and another company's, answer 500: each admission waited for its room's lock while holding one of the ten database connections. The limits are constants in the code, held in the server process (one process today), and not configurable.

| Limit | Value | Over it |
|---|---|---|
| Large requests in flight per account (bodies over 64 KiB, and every snapshot post), however many devices | 6 | Before the body is read: 503 on the companion's routes, 429 elsewhere, `RATE_LIMITED`, `Retry-After: 1` |
| Turns of one room's lock in the database | 2 | Wait in memory |
| Turns one member holds over all rooms | 4 | Wait in memory |
| Turns all room work holds over all rooms and members, of the pool's 10 connections | 8 | Wait in memory |
| Waiting for one room; of them one member | 128; 32 | 503, `SERVER_BUSY` |
| Waiting without a turn | 10 s | 503, `SERVER_BUSY` |
| No database connection in 5 s | | 503, `SERVER_BUSY` (`OFFLINE` on `/operations`), never 500 |

A companion's routes answer 503 and not 429 because companions built before 2026-12-23 settle anything below 500 as a refused save (it returns only with their 30 s capture sweep), and re-send a 503 with their next poll. A companion uploads one file at a time, so it holds at most one of the six; a seventh large save from one account at the same moment (eight agents saving together) gets a 503 and is sent again within about 2 s.

Room work never holds the last two connections, so requests that take no room lock (sign-in, reads, a heartbeat that changes no block) are not starved by it, however many members keep slow rooms busy. Room work of others, another company's included, can still be delayed or told to come back (503) while eight turns are held. Not bounded: requests that are not large and take no room lock (no general request rate limit exists), and an unsigned request's body (read and parsed, at most 1 MiB, then refused).

## Abuse matrix (CC-024)

| Abuse | Test | Positive control in it |
|---|---|---|
| Path traversal, hostile path spellings | `apps/server/test/abuse-matrix.integration.ts` | A legitimate path is admitted |
| Symlinks and other non-file modes | same; `apps/runner/src/materialize-*.test.mjs` | 100644 and 100755 are admitted; a relative link of the starting commit is recreated |
| A server path in a refusal reason | `apps/runner/src/refusal-reasons.test.mjs` | The same path is in the run log |
| Something unlisted in the trusted folder (it is mounted whole) | `apps/runner/src/check-gate.test.mjs`, `check-harness.docker.mjs` | The listed folder passes |
| A check file that loosens isolation or passes a ceiling | `apps/runner/src/check-gate.test.mjs` | A customer check at every ceiling is accepted |
| Oversized blobs, overlays, manifests | `abuse-matrix.integration.ts` | The exact limit is admitted |
| Deep, poisoned, malformed JSON | same | The server keeps serving |
| Stalled requests | `apps/server/test/pilot-serve-verification.e2e.ts` (the shipped entry point closes a stalled body within `COCURRENT_REQUEST_TIMEOUT_MS`) | The same request is counted and logged as a timeout |
| Too many large requests, slow rooms, a full pool | `apps/server/test/heavy-limit.integration.ts` | Other members and companies are served; the count returns to zero after every ending |
| Cross-company and cross-project ids on every registered route | `apps/server/test/isolation-routes.integration.ts` (a new route without a row fails it) | The rightful caller gets the expected status for the same ids |
| NUL and traversal selectors on every parameterised route | `abuse-matrix.integration.ts` | The sweep reaches real handlers |
| Operator commands: ids of another kind, traversal ids, linked stores | `apps/server/test/cli-inputs.integration.ts`, `export`, `expiry`, `deletion` suites | The same command with the right id and place works |
| Credential canaries | `abuse-matrix.integration.ts`, `credential-gate.integration.ts` | The canary is sent and searched for |
| A candidate that exits 0 or patches globals | `packages/analysis/test/trusted-check.test.ts`, `apps/runner/src/abuse-checks.docker.mjs` | The compatible candidate passes |
| A container that never ran or did not end | `apps/runner/src/demo-runner.test.mjs` | An exited container decides by its code |
| Signals, writes to the read-only trusted files, candidate and image (`/tmp`, `/dev/shm` and `/dev/mqueue` do take files), the harness's memory, survivors, floods, fork bombs, endless loops | `apps/runner/src/abuse-checks.docker.mjs` (container job) | Each attack says what it managed |
| Against the starting harness: exit 0 early, a forged result, replaced tests or configuration, any change to the saved work or the check (write, rename, mount over, shadow, a planted package), leftovers between commands (files, shared memory, processes), floods | `apps/runner/src/check-harness.docker.mjs` (container job) | The working candidate passes |

**On the host that runs checks set `kernel.yama.ptrace_scope` to 1** (Ubuntu's default; `sysctl kernel.yama.ptrace_scope`). The candidate runs as the harness's own user, and only that kernel setting keeps it out of its parent's memory. Without it, even a check that judges from outside can be tampered with by the code it checks. Nothing refuses to run without it. Containers share the host's kernel, so it is set on the host, not in the image. Docker Desktop on macOS has no Yama at all (measured, 6.12 linuxkit): a candidate there opens the harness's memory. The test of this is skipped on such a kernel, except where `CI` is set.

### What holds in the starting harness's check, and what does not

With a `check.json` the runner lays the project out on the host once (the `candidate` paths of the saved work, without `package.json` or `node_modules`, then the protected files) and mounts it read-only at `/candidate`. The folders named under `writable` and `produces` are each a tmpfs on top of it (`nosuid`, `nodev`, `noexec`, but for those named under `runnable`, below). The candidate has no capability that changes a mount.

#### Folders that may run programs

A `produces` folder that `check.json` also names under `runnable` is mounted without `noexec`, so a program built there can be run. `nosuid` and `nodev` stay, and `/tmp` and every other folder stay `noexec`. It is part of `check.json`, which is a trusted file, so it is covered by the approval. What it changes: code of the participants that already runs during a check (their sources, under test or at build) can write a native binary into such a folder and execute it, and the folder stays writable to the later commands. Without it they can run only the programs of the image and scripts given to its interpreters. The container's other bounds are unchanged (no network, uid 1000, read-only root, no capabilities, `no-new-privileges`, memory, CPU and process limits, every other process killed between commands). **No independent security test has covered this.** One has to, before it is relied on against hostile participants: native code reaches the kernel's system calls more directly than an interpreter's, under Docker's default seccomp profile.

**A pass accounts for what was saved.** A saved path that was not taken from a `candidate` path, has no protected file in its place, lies in no `produces` folder and is not named under `ignored` makes a passing run `incomplete`; the result names it.

**Rule for whoever writes the check: never let a tool look for tests in a candidate path.** A test found there is loaded into the process that judges and can write the verdict. Name the operator's tests (Jest `--roots "<rootDir>/test"`, Vitest `--dir test`, `node --test` with files or a glob).

A command that changes the harness's limits, priority, processor set or memory score, which later commands would inherit, ends the check.

**Holds:** every file of the check and of the saved work is read-only for the whole run. It cannot be written, renamed, replaced, deleted or mounted over, and no file or package can be added beside it.

**Does not hold:**

- Code loaded into the process that judges (a source file a test imports) can replace the assertions, write its own report or leave with 0.
- What a tool writes to `/tmp` and reads again within one command (the transform caches of Jest and tsx) can be changed by a candidate process running beside it.
- Tools pick up some files by themselves in candidate folders (`tsconfig.json`, `conftest.py`, `__mocks__`). A judge that has to hold against hostile code belongs outside every candidate path.
- What a command produced stays writable for the later commands, also when trusted code made it.

Where participants may be hostile, the judge must be its own program that runs their code as a child process and compares its answers, as the account check does.

## Trusted check entrypoint invariant
Resolve profile commands from the immutable acceptance harness root (for example /checks in the runner image), using its trusted package.json, lockfile, compiler/test configuration and scripts. Candidate source is mounted separately at /candidate and is the subject under test. Never resolve `pnpm test:integration` from a participant-editable package.json: changing that script to `true` must not manufacture a pass. The harness explicitly imports/compiles the candidate source through reviewed paths and keeps its expected assertions read-only. A candidate lockfile/dependency change requires a new approved image/profile before verification. RUN-02 must include a negative case which tampers with candidate package scripts and test configuration while the trusted failing assertion still fails.
