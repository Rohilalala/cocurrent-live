import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { findCredentials } from "@cocurrent/contracts";
import { findCredentials as companionFind } from "../../companion/proof/lib/capture.mjs";
import {
  KEY_BOUNDARIES,
  KEY_LAYOUTS,
  KNOWN_FALSE_POSITIVES,
  KNOWN_MISSES,
  NOT_KEYS,
} from "./support/key-layouts.js";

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
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BECH32 = "QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L";
const base64Pem = (label: string, n = 64) =>
  Buffer.from(`${armor(label)}\n${chars(`b64 ${label}`, n, BASE64)}\n`).toString("base64");
const slackBody = () => `${chars("slack-a", 12, "0123456789")}-${chars("slack-b", 24)}`;
/** One random-bodied token per provider VARIANT, grouped in spec order. */
const POSITIVES: [string, string][] = [
  ["anthropic", `sk-ant-api03-${chars("anthropic", 93, URLSAFE)}AA`],
  ["anthropic", `sk-ant-${chars("anthropic-min", 24)}`],
  // Random lowercase bodies, with or without dashes and digits, are not human-readable words.
  ["anthropic", `sk-ant-${chars("lower", 30, "abcdefghijklmnopqrstuvwxyz")}`],
  [
    "anthropic",
    `sk-ant-${chars("lower-a", 12, "abcdefghijklmnopqrstuvwxyz0123456789")}-${chars("lower-b", 12, "abcdefghijklmnopqrstuvwxyz0123456789")}`,
  ],
  ...["proj", "svcacct", "admin", "None"].map((kind): [string, string] => [
    "openai",
    `sk-${kind}-${chars(`openai ${kind}`, 64, URLSAFE)}`,
  ]),
  ["openai", `sk-${chars("openai-legacy", 48)}`],
  ...["p", "o", "u", "s", "r"].map((k): [string, string] => [
    "github",
    `gh${k}_${chars(`gh ${k}`, 36)}`,
  ]),
  ["github", `ghs_${chars("gh long", 40)}`],
  ["github", `github_pat_${chars("pat-a", 22)}_${chars("pat-b", 59)}`],
  ...["b", "p", "a", "e", "r", "s"].map((k): [string, string] => [
    "slack",
    `xox${k}-${slackBody()}`,
  ]),
  ["slack", `xoxe.xoxp-${slackBody()}`],
  [
    "slack",
    `xapp-1-${chars("xapp-a", 11, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")}-${chars("xapp-b", 13, "0123456789")}-${chars("xapp-c", 64, "0123456789abcdef")}`,
  ],
  ["slack", `xwfp-${slackBody()}`],
  ["notion", `ntn_${chars("notion", 46)}`],
  ["notion", `secret_${chars("notion-secret", 43)}`],
  ["aws", `AKIA${chars("aws", 16, B32)}`],
  ["aws", `ASIA${chars("aws-session", 16, B32)}`],
  ["google", `AIza${chars("google", 35, URLSAFE)}`],
  ["stripe", `sk_live_${chars("stripe", 99)}`],
  ["stripe", `rk_live_${chars("stripe-rk", 40)}`],
  ["stripe", `sk_org_${chars("stripe-org", 30)}`],
  ["stripe_test", `sk_test_${chars("stripe-test", 40)}`],
  ["stripe_test", `rk_test_${chars("stripe-rk-test", 40)}`],
  ["huggingface", `hf_${chars("huggingface", 34)}`],
  ["private_key", pem("PRIVATE KEY")],
  ["private_key_base64", base64Pem("PRIVATE KEY")],
  ["age", `AGE-SECRET-KEY-1${chars("age", 58, BECH32)}`],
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
  `a-${github}\n`,
  `AKIA${chars("aws glued", 16, B32)}x\n`,
  `${github.slice(0, -1)}\n`,
  `AKIA${chars("aws glued", 16, B32)}-old\n`,
  `AKIA${chars("aws glued", 16, B32)}_old\n`,
  `sk-ant-${chars("anthropic-short", 23)}\n`,
  // Human-readable vendor documentation placeholders.
  `SLACK_BOT_TOKEN=xoxb-${"your-slack-bot-token"}\n`,
  `OPENAI_API_KEY=sk-proj-${"your-openai-api-key-here"}\n`,
  `ANTHROPIC_API_KEY=sk-ant-${"your-anthropic-key-goes-here"}\n`,
  // A private key header with no key material after it.
  `const HEADER = "${armor("RSA PRIVATE KEY")}";\n`,
  `if (pem.startsWith("${armor("PRIVATE KEY")}")) parse(pem);\n`,
  `${armor("PRIVATE KEY")}\n${chars("doc key", 24, BASE64)}...\n`,
  `${armor("OPENSSH PRIVATE KEY")}\n...\n${"-".repeat(5)}END OPENSSH PRIVATE KEY${"-".repeat(5)}\n`,
  "export const greeting = 'sk-ant- ghp_ AKIA eyJ';\n",
  `${armor("PUBLIC KEY")}\n${chars("pub", 64, BASE64)}\n`,
  `${armor("RSA PUBLIC KEY")}\n${chars("rsa pub", 64, BASE64)}\n`,
  `${armor("CERTIFICATE")}\n${chars("cert", 64, BASE64)}\n`,
  `ssh-ed25519 ${chars("ssh pub", 68, BASE64)} user@host\n`,
  // An age identity one character short, and base64 of a header alone or of a certificate.
  `AGE-SECRET-KEY-1${chars("age short", 57, BECH32)}\n`,
  `tls.key: ${Buffer.from(armor("PRIVATE KEY")).toString("base64")}\n`,
  `tls.crt: ${base64Pem("CERTIFICATE")}\n`,
];

/** Raw-text spellings a token sits in without decoding: JSON escapes and URL-encoded bytes. */
const ESCAPED = [
  (t: string) => `{"a":"line\\n${t}"}`,
  (t: string) => `{"a":"x\\r${t}"}`,
  (t: string) => `{"a":"x\\t${t}"}`,
  (t: string) => `{"a":"x\\b${t}"}`,
  (t: string) => `{"a":"x\\f${t}"}`,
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
  // Armor headers that almost lead to key material, as text and as 1 MiB of UTF-16.
  const armorLines = `${armor("PRIVATE KEY")}\n${`Ab: ${"x".repeat(200)}\n`.repeat(9)}${"A".repeat(63)}\n`;
  yield ["private_key", fill(armorLines)];
  yield ["private_key", Buffer.concat([fill(armorLines).subarray(1), Buffer.from([0])])];
  yield [
    "private_key",
    Buffer.from(
      fill(armorLines)
        .toString("latin1")
        .slice(0, MIB / 2),
      "utf16le",
    ),
  ];
  // Armor lines each ending in a key header, plus one NUL (both views); headers padded with runs
  // just too short to count; and a window full of allowed separators.
  yield [
    "private_key",
    Buffer.concat([fill(`Comment: ${"x".repeat(40)} ${armor("PRIVATE KEY")}\n`), Buffer.from([0])]),
  ];
  yield ["private_key", fill(`${armor("PRIVATE KEY")}\n${`${"A".repeat(15)} `.repeat(20)}`)];
  yield ["private_key", fill(`${armor("PRIVATE KEY")}${" ,'\"#>:-".repeat(300)}`)];
  // The decode list's quote joiner, an armor line of one long word, and base64 of key headers.
  yield ["private_key", fill(`${armor("PRIVATE KEY")}${'" . "'.repeat(400)}`)];
  yield ["private_key", fill(`${armor("PRIVATE KEY")}\nA: ${"x".repeat(2040)}\n`)];
  yield [
    "private_key_base64",
    fill(Buffer.from(`${armor("PRIVATE KEY")}\n`.repeat(400)).toString("base64")),
  ];
}

/** Milliseconds `find` takes on `bytes`. */
function elapsed(find: (bytes: Buffer) => unknown, bytes: Buffer): number {
  const started = performance.now();
  find(bytes);
  return performance.now() - started;
}

/** Each finding of `token` as [signature, blocks]. */
const blocks = (token: string) => findCredentials(Buffer.from(token)).map((f) => [f.id, f.block]);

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

  test("an ASCII token in UTF-16LE or UTF-16BE is found anywhere in the file, by both", () => {
    const utf16 = Buffer.from(`NAME=${github}\n`, "utf16le");
    for (const buffer of [
      Buffer.concat([Buffer.from("a".repeat(8100)), utf16]),
      Buffer.from(utf16).swap16(),
      Buffer.concat([Buffer.from("漢字".repeat(3000), "utf16le"), utf16]),
    ]) {
      for (const find of [findCredentials, companionFind]) {
        expect(
          find(buffer)
            .filter((f) => f.block)
            .map((f) => f.id),
        ).toEqual(["github"]);
      }
    }
  });

  test("a sequential doc-style body with digits still blocks (known limit)", () => {
    expect(
      findCredentials(Buffer.from(`ghp_${"1234567890"}${"abcdefghijklmnopqrstuvwxyz"}`)),
    ).toMatchObject([{ id: "github", block: true }]);
  });

  test("private keys block in every real layout, by both, and a header without enough material does not", () => {
    for (const [want, table] of [
      [true, KEY_LAYOUTS],
      [false, NOT_KEYS],
      [true, KEY_BOUNDARIES],
      [false, KNOWN_MISSES],
      [true, KNOWN_FALSE_POSITIVES],
    ] as const) {
      for (const [label, text] of table) {
        for (const find of [findCredentials, companionFind]) {
          const blocked = find(Buffer.from(text)).some((f) => f.block && f.id === "private_key");
          expect([label, blocked]).toEqual([label, want]);
        }
      }
    }
  });

  test("the key window ends mid-line at a character no layout uses, and not at one a layout uses", () => {
    const body = [0, 1, 2, 3].map((i) => chars(`stop ${String(i)}`, 64, BASE64)).join("\n");
    const cases: [string, boolean][] = [
      ...[..."().;=|*%<&_{}[]!?@$"].map((c): [string, boolean] => [c, false]),
      ...[":", "-", "`", ",", '"', "'", "\\", "+", "/", "#", ">", "\t", " "].map(
        (c): [string, boolean] => [c, true],
      ),
    ];
    for (const [c, want] of cases) {
      const text = `${armor("RSA PRIVATE KEY")}\nx${c}\n${body}\n`;
      for (const find of [findCredentials, companionFind]) {
        const blocked = find(Buffer.from(text)).some((f) => f.block && f.id === "private_key");
        expect([c, blocked]).toEqual([c, want]);
      }
    }
  });

  test("a base64-encoded PEM (a Secret's data:) blocks at each byte alignment, on one line or wrapped; a header alone, a certificate or a public key does not", () => {
    const table = [...KEY_LAYOUTS, ...NOT_KEYS];
    const cases: [string, boolean][] = [
      ["PEM", true],
      ["legacy encrypted PEM", true],
      ["PGP block with a version header", true],
      ["a parser constant", false],
      ["63 base64 characters before the END line", false],
      ["a header right before a certificate", false],
      ["a public key", false],
      ["a certificate", false],
    ];
    for (const [label, want] of cases) {
      const text = table.find(([l]) => l === label)?.[1] ?? "";
      for (const lead of ["", "{", '{"']) {
        const b64 = Buffer.from(`${lead}${text}`).toString("base64");
        for (const value of [b64, `|\n    ${(b64.match(/.{1,76}/g) ?? []).join("\n    ")}`]) {
          const secret = `apiVersion: v1\nkind: Secret\ndata:\n  tls.key: ${value}\n`;
          for (const find of [findCredentials, companionFind]) {
            const found = find(Buffer.from(secret)).filter((f) => f.block);
            expect([label, lead, value === b64, found.map((f) => f.id)]).toEqual([
              label,
              lead,
              value === b64,
              want ? ["private_key_base64"] : [],
            ]);
          }
        }
      }
    }
  });

  test("a key after a certificate in one wrapped base64 stream blocks wherever its prefix falls", () => {
    const key = KEY_LAYOUTS.find(([l]) => l === "PEM")?.[1] ?? "";
    const end = `${"-".repeat(5)}END CERTIFICATE${"-".repeat(5)}`;
    // Every byte alignment, and prefixes cut by a line break at each wrap width: the key sits after
    // other base64 in the same run, so no start boundary may apply to this signature.
    for (let extra = 0; extra < 48; extra += 1) {
      const cert = `${armor("CERTIFICATE")}\n${chars(`cert ${String(extra)}`, 700 + extra, BASE64)}\n${end}\n`;
      // After a certificate, and after text that is no PEM at all (then the key's own prefix, cut
      // by a line break, is the only one in the stream).
      for (const [lead, width] of [
        [cert, 64],
        [cert, 76],
        [`notes ${"n".repeat(extra)}\n`, 64],
        [`notes ${"n".repeat(extra)}\n`, 76],
      ] as const) {
        const stream = (
          Buffer.from(lead + key)
            .toString("base64")
            .match(new RegExp(`.{1,${String(width)}}`, "g")) ?? []
        ).join("\n");
        for (const find of [findCredentials, companionFind]) {
          const found = find(Buffer.from(stream)).filter((f) => f.block);
          expect([extra, width, found.map((f) => f.id)]).toEqual([
            extra,
            width,
            ["private_key_base64"],
          ]);
        }
      }
    }
  });

  test("private_key_base64 decodes at most 512 characters after its prefix, whitespace included", () => {
    // Header (27) + newline + "Comment: " + c + newline + 64 body characters = 102 + c decoded bytes;
    // the prefix and 512 more characters decode to 394 bytes, so c = 292 reaches the 64th character.
    const body = chars("b64 limit", 64, BASE64);
    const encoded = (c: number) =>
      Buffer.from(
        `${armor("PRIVATE KEY")}\nComment: ${"x ".repeat(c).slice(0, c)}\n${body}\n`,
      ).toString("base64");
    for (const [c, want] of [
      [292, ["private_key_base64"]],
      [293, []],
    ] as const) {
      for (const find of [findCredentials, companionFind]) {
        const found = find(Buffer.from(`v: ${encoded(c)}\n`)).filter((f) => f.block);
        expect([c, found.map((f) => f.id)]).toEqual([c, want]);
      }
    }
    // A line break counts toward the 512: the same stream wrapped at 64 no longer reaches it.
    const wrapped = (encoded(292).match(/.{1,64}/g) ?? []).join("\n");
    for (const find of [findCredentials, companionFind]) {
      expect(find(Buffer.from(`v: ${wrapped}\n`)).filter((f) => f.block)).toEqual([]);
    }
  });

  test("private_key_base64 reads its decoded bytes as latin1, as the scan reads every file", () => {
    // A latin1 no-break space between two runs is whitespace; as UTF-8 it would end the material.
    const text = `${armor("PRIVATE KEY")}\n${chars("nb1", 32, BASE64)}\u00a0${chars("nb2", 40, BASE64)}\n`;
    const value = Buffer.from(text, "latin1").toString("base64");
    for (const find of [findCredentials, companionFind]) {
      expect(find(Buffer.from(`v: ${value}\n`)).map((f) => [f.id, f.block])).toEqual([
        ["private_key_base64", true],
      ]);
    }
  });

  test("age: AGE-SECRET-KEY-1 and exactly 58 upper-case bech32 characters, and it blocks", () => {
    const body = chars("age bounds", 58, BECH32);
    const swap = (c: string) => `${body.slice(0, 20)}${c}${body.slice(21)}`;
    for (const find of [findCredentials, companionFind]) {
      expect(find(Buffer.from(`AGE-SECRET-KEY-1${body}\n`)).map((f) => [f.id, f.block])).toEqual([
        ["age", true],
      ]);
      for (const other of [
        body.slice(1),
        `${body}Q`,
        swap("1"),
        swap("B"),
        swap("I"),
        swap("O"),
        body.toLowerCase(),
      ]) {
        expect([other.length, find(Buffer.from(`AGE-SECRET-KEY-1${other}\n`))]).toEqual([
          other.length,
          [],
        ]);
      }
    }
  });

  test("placeholder words: the whole body, dashes or underscores, lowercase only", () => {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const blocking = [
      `sk-ant-abc-def${chars("tail", 30)}`, // starts like words, then random
      `sk-ant-${[1, 2, 3, 4].map((i) => chars(`mixed ${String(i)}`, 6, letters)).join("-")}`,
    ];
    for (const token of blocking) {
      for (const find of [findCredentials, companionFind]) {
        expect([token.slice(0, 14), find(Buffer.from(token)).map((f) => f.block)]).toEqual([
          token.slice(0, 14),
          [true],
        ]);
      }
    }
    for (const find of [findCredentials, companionFind]) {
      expect(find(Buffer.from(`sk-proj-${"your_openai_api_key_here"}`))).toEqual([]);
    }
  });

  test("GitHub body bounds: classic 36, or 37 to 255 with a digit; fine-grained 22-255 _ 59-255", () => {
    const digit = (label: string, n: number) => `${chars(label, n - 1)}7`;
    const cases: [string, boolean][] = [
      [`ghp_${digit("min", 37)}`, true],
      [`ghp_${digit("max", 255)}`, true],
      [`ghp_${digit("over", 256)}`, false],
      [`ghs_${chars("camel", 41, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")}`, false],
      [`github_pat_${chars("a", 21)}_${chars("b", 59)}`, false],
      [`github_pat_${chars("a", 255)}_${chars("b", 255)}`, true],
      [`github_pat_${chars("a", 256)}_${chars("b", 59)}`, false],
      [`github_pat_${chars("a", 22)}_${chars("b", 58)}`, false],
      [`github_pat_${chars("a", 22)}_${chars("b", 256)}`, false],
    ];
    for (const [token, want] of cases) {
      for (const find of [findCredentials, companionFind]) {
        expect([token.length, find(Buffer.from(token)).some((f) => f.id === "github")]).toEqual([
          token.length,
          want,
        ]);
      }
    }
  });

  test("warn-only by decision: google and stripe_test never block; live Stripe keys do", () => {
    expect(blocks(`AIza${chars("g", 35, URLSAFE)}`)).toEqual([["google", false]]);
    expect(blocks(`sk_test_${chars("t", 40)}`)).toEqual([["stripe_test", false]]);
    expect(blocks(`rk_test_${chars("r", 40)}`)).toEqual([["stripe_test", false]]);
    expect(blocks(`sk_live_${chars("l", 40)}`)).toEqual([["stripe", true]]);
    for (const token of [`AIza${chars("g", 35, URLSAFE)}`, `sk_test_${chars("t", 40)}`]) {
      expect(companionFind(Buffer.from(token)).map((f) => f.block)).toEqual([false]);
    }
  });

  test("with a NUL in the buffer: the raw view still finds a token after a letter and a NUL, once", () => {
    for (const find of [findCredentials, companionFind]) {
      const glued = find(Buffer.from(`x\0${github}\n`));
      expect(glued.map((f) => [f.id, f.line])).toEqual([["github", 1]]);
      // An ASCII token is reported once even though the NUL-free view sees it too.
      expect(find(Buffer.from(`${github}\n\0`)).map((f) => [f.id, f.line])).toEqual([
        ["github", 1],
      ]);
      // UTF-16 findings come from the NUL-free view: line unknown.
      expect(find(Buffer.from(`NAME=${github}\n`, "utf16le")).map((f) => [f.id, f.line])).toEqual([
        ["github", null],
      ]);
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
      "PGP PRIVATE KEY BLOCK",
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
    // Armor headers before the key material: legacy encrypted PEM, PGP, and the SSH2 format.
    const body = chars("pem headers", 70, BASE64);
    for (const text of [
      `${armor("RSA PRIVATE KEY")}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,${chars("iv", 32, "0123456789ABCDEF")}\n\n${body}\n`,
      `${armor("PGP PRIVATE KEY BLOCK")}\nVersion: GnuPG v2\nComment: test\n\n${body}\n`,
      `${"-".repeat(4)} BEGIN SSH2 ENCRYPTED PRIVATE KEY ${"-".repeat(4)}\nComment: "rsa-key-1"\n${body}\n`,
      `{"k":"${"-".repeat(4)} BEGIN SSH2 ENCRYPTED PRIVATE KEY ${"-".repeat(4)}\\nComment: \\"rsa\\"\\n${body}\\n"}`,
    ]) {
      for (const find of [findCredentials, companionFind]) {
        expect([text.slice(0, 40), find(Buffer.from(text)).map((f) => f.id)]).toEqual([
          text.slice(0, 40),
          ["private_key"],
        ]);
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

  // The two tests below are CPU-bound: about 3 s and 9 s on an M-series Mac; one pass over the
  // adversarial buffers (both implementations) takes 3.2 s in node:24.20.0-bookworm with --cpus=2.
  // A shared CI runner is several times slower, hence 60 s and 120 s, not vitest's 5 s.
  test("agrees with the companion's capture gate on every buffer (same spec file)", () => {
    const buffers = [
      ...POSITIVES.map(([, token]) => Buffer.from(`k=${token}\n`)),
      Buffer.from(POSITIVES.map(([, token]) => token).join("\n")),
      ...CONTROLS.map((text) => Buffer.from(text)),
      Buffer.from(`é ✓ ${github}\n${POSITIVES[0]?.[1] ?? ""}`),
      Buffer.concat([Buffer.from("a".repeat(8100)), Buffer.from(`NAME=${github}\n`, "utf16le")]),
    ];
    for (const buffer of buffers) {
      expect(companionFind(buffer)).toEqual(findCredentials(buffer));
    }
    for (const [id, buffer] of adversarial()) {
      expect([id, companionFind(buffer)]).toEqual([id, findCredentials(buffer)]);
    }
  }, 60_000);

  test("no pattern backtracks: each adversarial buffer scans in linear time (1 MiB, then 2 MiB)", () => {
    for (const [name, find] of [
      ["contracts", findCredentials],
      ["companion", companionFind],
    ] as const) {
      for (const [id, buffer] of adversarial()) {
        const once = elapsed(find, buffer);
        const twice = elapsed(find, Buffer.concat([buffer, buffer]));
        // Doubling the input doubles a linear scan and quadruples a backtracking one; a ratio holds
        // on a slow runner where a wall-clock budget does not. 20 ms absorbs timer and GC noise.
        expect([name, id, twice < 3 * once + 20]).toEqual([name, id, true]);
      }
    }
  }, 120_000);

  test("docs/SECURITY.md names every signature of specs/credential-signatures.json", () => {
    const doc = readFileSync(new URL("../../../docs/SECURITY.md", import.meta.url), "utf8");
    for (const { id } of spec.signatures) {
      expect([id, doc.includes(`\`${id}\``)]).toEqual([id, true]);
    }
  });
});
