import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { findCredentials } from "@cocurrent/contracts";
import { findCredentials as companionFind } from "../../companion/proof/lib/capture.mjs";

/**
 * R12: plaintext credentials inside ordinary source. One signature file,
 * specs/credential-signatures.json, read by `findCredentials` in @cocurrent/contracts (the blob
 * route) and by the companion's capture gate. Both must agree on every buffer, so a genuine
 * companion never uploads bytes the server then refuses. Every token-shaped string here is built
 * at run time from a hash; none is committed as a literal.
 */

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const URLSAFE = `${ALNUM}_-`;

/** `n` characters of `alphabet`, derived from `label`. */
function chars(label: string, n: number, alphabet = ALNUM): string {
  let out = "";
  for (let i = 0; out.length < n; i += 1) {
    for (const byte of createHash("sha256").update(`${label}:${i}`).digest()) {
      out += alphabet[byte % alphabet.length];
    }
  }
  return out.slice(0, n);
}

const github = `ghp_${chars("github", 36)}`;
const BASE64 = `${ALNUM}+/`;
/** A PEM armor line, assembled at run time so no file here holds a private key header. */
const armor = (label: string) => `${"-".repeat(5)}BEGIN ${label}${"-".repeat(5)}`;
const pem = (label: string) =>
  `${armor(label)}\\n${chars(`pem ${label}`, 64, BASE64)}\\n${chars(`pem2 ${label}`, 40, BASE64)}`;
const POSITIVES: [string, string][] = [
  ["anthropic", `sk-ant-api03-${chars("anthropic", 93, URLSAFE)}AA`],
  ["openai", `sk-proj-${chars("openai", 64, URLSAFE)}`],
  ["openai", `sk-${chars("openai-legacy", 48)}`],
  ["github", github],
  ["github", `github_pat_${chars("pat-a", 22)}_${chars("pat-b", 59)}`],
  ["slack", `xoxb-${chars("slack-a", 12, "0123456789")}-${chars("slack-b", 24)}`],
  [
    "slack",
    `xapp-1-${chars("xapp-a", 11, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")}-${chars("xapp-b", 13, "0123456789")}-${chars("xapp-c", 64, "0123456789abcdef")}`,
  ],
  ["notion", `ntn_${chars("notion", 46)}`],
  ["aws", `AKIA${chars("aws", 16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`],
  ["google", `AIza${chars("google", 35, URLSAFE)}`],
  ["stripe", `sk_live_${chars("stripe", 99)}`],
  ["huggingface", `hf_${chars("huggingface", 34)}`],
  ["private_key", pem("PRIVATE KEY")],
  [
    "jwt",
    `eyJ${chars("jwt-h", 30, URLSAFE)}.eyJ${chars("jwt-p", 60, URLSAFE)}.${chars("jwt-s", 43, URLSAFE)}`,
  ],
];

/** Look like credentials to a person, but are not blocking matches. */
const CONTROLS = [
  '{ "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } }\n',
  `aws_access_key_id = AKIA${chars("aws-doc", 9, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}EXAMPLE\n`,
  `token = "ghp_${"ab".repeat(18)}"\n`,
  `token = "ghp_${"abc".repeat(12)}"\n`,
  `x${github}\n`,
  `${github}x\n`,
  `${github.slice(0, -1)}\n`,
  "export const greeting = 'sk-ant- ghp_ AKIA eyJ';\n",
  `${armor("PUBLIC KEY")}\n${chars("pub", 64, BASE64)}\n`,
  `${armor("RSA PUBLIC KEY")}\n${chars("rsa pub", 64, BASE64)}\n`,
  `${armor("CERTIFICATE")}\n${chars("cert", 64, BASE64)}\n`,
  `ssh-ed25519 ${chars("ssh pub", 68, BASE64)} user@host\n`,
];

/** Raw-text spellings a token sits in without decoding: JSON escapes and URL-encoded bytes. */
const ESCAPED = [
  (t: string) => `{"a":"line\\n${t}"}`,
  (t: string) => `{"a":"x\\r${t}"}`,
  (t: string) => `{"a":"x\\t${t}"}`,
  (t: string) => `{"a":"\\u0022${t}\\u0022"}`,
  (t: string) => `Authorization:%20Bearer%20${t}`,
  (t: string) => `%22${t}%22`,
  (t: string) => `https://h/?q=a%3D${t}`,
];

const MIB = 1 << 20;
const fill = (unit: string): Buffer =>
  Buffer.from(unit.repeat(Math.ceil(MIB / unit.length)).slice(0, MIB), "latin1");

const spec = JSON.parse(
  readFileSync(new URL("../../../specs/credential-signatures.json", import.meta.url), "utf8"),
) as { signatures: { id: string; block: boolean; prefixes: string[] }[] };

/**
 * 1 MiB buffers per signature prefix, built to make a backtracking engine rescan a long token run
 * from every start or re-split it between adjacent quantifiers. Generated one at a time.
 */
function* adversarial(): Generator<[string, Buffer]> {
  for (const { id, prefixes } of spec.signatures) {
    for (const p of prefixes) {
      for (const unit of [
        p,
        `.${p}${"a".repeat(1100)}`,
        `.${p}a.${p}${"a".repeat(2100)} `,
        `\\n${p}`,
        `%20${p}${"a".repeat(1100)}`,
      ]) {
        yield [id, fill(unit)];
      }
      yield [id, fill(`.${p}${"a".repeat(23)} `)];
    }
  }
}

describe("findCredentials", () => {
  test("finds every provider signature, with its byte offset and line only", () => {
    for (const [id, token] of POSITIVES) {
      const text = `{\n  "a": 1,\n  "key": "${token}"\n}\n`;
      const found = findCredentials(Buffer.from(text));
      const block = spec.signatures.find((s) => s.id === id)?.block;
      expect([id, found]).toEqual([id, [{ id, block, offset: text.indexOf(token), line: 3 }]]);
      expect(JSON.stringify(found)).not.toContain(token.slice(-8));
    }
    expect(new Set(POSITIVES.map(([id]) => id))).toEqual(new Set(spec.signatures.map((s) => s.id)));
    // One token per line, listed in signature order: findings come back in that order.
    const lines = findCredentials(Buffer.from(POSITIVES.map(([, token]) => token).join("\n")));
    expect(lines.map((f) => [f.id, f.line])).toEqual(POSITIVES.map(([id], i) => [id, i + 1]));
  });

  test("a token right after a JSON escape or a URL-encoded byte is found by both", () => {
    for (const [id, token] of POSITIVES.filter(([i]) => i !== "jwt")) {
      for (const wrap of ESCAPED) {
        const buffer = Buffer.from(wrap(token));
        for (const find of [findCredentials, companionFind]) {
          expect([wrap(id), find(buffer).map((f) => f.id)]).toEqual([wrap(id), [id]]);
        }
      }
    }
  });

  test("four distinct body bytes is a token; three or fewer is a placeholder", () => {
    for (const find of [findCredentials, companionFind]) {
      expect(find(Buffer.from(`ghp_${"abcd".repeat(9)}`)).map((f) => f.id)).toEqual(["github"]);
      expect(find(Buffer.from(`ghp_${"abc".repeat(12)}`))).toEqual([]);
    }
  });

  test("a PEM private key header blocks in every variant, raw or JSON-escaped; public keys do not", () => {
    for (const label of [
      "PRIVATE KEY",
      "RSA PRIVATE KEY",
      "EC PRIVATE KEY",
      "DSA PRIVATE KEY",
      "OPENSSH PRIVATE KEY",
      "ENCRYPTED PRIVATE KEY",
    ]) {
      const body = chars(`pem ${label}`, 64, BASE64);
      for (const text of [
        `${armor(label)}\n${body}\n`,
        `${armor(label)}\r\n${body}\r\n`,
        `{"type":"service_account","private_key":"${armor(label)}\\n${body}\\n"}`,
      ]) {
        for (const find of [findCredentials, companionFind]) {
          expect([label, find(Buffer.from(text)).map((f) => [f.id, f.block])]).toEqual([
            label,
            [["private_key", true]],
          ]);
        }
      }
    }
  });

  test("offsets are bytes: multi-byte text before the token moves the offset by its bytes", () => {
    const prefix = "é ✓ ";
    const found = findCredentials(Buffer.from(`${prefix}${github}`));
    expect(found.map((f) => f.offset)).toEqual([Buffer.byteLength(prefix)]);
  });

  test("references, placeholders, glued and truncated tokens and bare prefixes block nothing", () => {
    for (const text of CONTROLS) {
      expect([text, findCredentials(Buffer.from(text)).filter((f) => f.block)]).toEqual([text, []]);
    }
    expect(findCredentials(Buffer.from(POSITIVES.at(-1)?.[1] ?? ""))).toMatchObject([
      { id: "jwt", block: false },
    ]);
  });

  test("agrees with the companion's capture gate on every buffer (same spec file)", () => {
    const buffers = [
      ...POSITIVES.map(([, token]) => Buffer.from(`k=${token}\n`)),
      Buffer.from(POSITIVES.map(([, token]) => token).join("\n")),
      ...CONTROLS.map((text) => Buffer.from(text)),
    ];
    for (const buffer of buffers) {
      expect(companionFind(buffer)).toEqual(findCredentials(buffer));
    }
    for (const [id, buffer] of adversarial()) {
      expect([id, companionFind(buffer)]).toEqual([id, findCredentials(buffer)]);
    }
  });

  test("no pattern backtracks: each adversarial 1 MiB buffer scans in under 250 ms", () => {
    for (const [name, find] of [
      ["contracts", findCredentials],
      ["companion", companionFind],
    ] as const) {
      for (const [id, buffer] of adversarial()) {
        const started = performance.now();
        find(buffer);
        const ms = performance.now() - started;
        expect([name, id, ms < 250]).toEqual([name, id, true]);
      }
    }
  });

  test("docs/SECURITY.md names every signature of specs/credential-signatures.json", () => {
    const doc = readFileSync(new URL("../../../docs/SECURITY.md", import.meta.url), "utf8");
    for (const { id } of spec.signatures) {
      expect([id, doc.includes(`\`${id}\``)]).toEqual([id, true]);
    }
  });
});
