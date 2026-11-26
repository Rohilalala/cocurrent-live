import { createHash } from "node:crypto";

/**
 * Private-key layouts for the key-material rule (specs/credential-signatures.json `keyMaterial`):
 * every shape a real key is stored in must block, and a header without enough key material must
 * not. Shared by the unit test (both findCredentials implementations) and the blob route test.
 * Everything is assembled at run time from hashes: no file holds a key or a bare key header.
 */

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** `n` characters of `alphabet`, derived from `label`. */
export function chars(label: string, n: number, alphabet = B64): string {
  let out = "";
  for (let i = 0; out.length < n; i += 1) {
    for (const byte of createHash("sha256").update(`${label}:${i}`).digest()) {
      out += alphabet[byte % alphabet.length];
    }
  }
  return out.slice(0, n);
}

export const armor = (label: string, end = false) =>
  `${"-".repeat(5)}${end ? "END" : "BEGIN"} ${label}${"-".repeat(5)}`;
const H = armor("RSA PRIVATE KEY");
const F = armor("RSA PRIVATE KEY", true);
const lines = (label: string, width = 64, count = 6) =>
  Array.from({ length: count }, (_, i) => chars(`${label} ${String(i)}`, width));
const L = lines("key");
const indent = (prefix: string) => L.map((l) => `${prefix}${l}`).join("\n");
const ssh2 = (end: boolean) =>
  `${"-".repeat(4)} ${end ? "END" : "BEGIN"} SSH2 ENCRYPTED PRIVATE KEY ${"-".repeat(4)}`;

export const KEY_LAYOUTS: [string, string][] = [
  ["PEM", `${H}\n${L.join("\n")}\n${F}\n`],
  [
    "YAML block scalar (Secret stringData), 4-space indent",
    `apiVersion: v1\nkind: Secret\nstringData:\n  tls.key: |\n    ${H}\n${indent("    ")}\n    ${F}\n`,
  ],
  ["tab-indented <<-EOF heredoc", `cat <<-EOF > key\n\t${H}\n${indent("\t")}\n\t${F}\nEOF\n`],
  ["indented Python string", `KEY = """\n    ${H}\n${indent("    ")}\n    ${F}\n"""\n`],
  ["trailing space after the header", `${H} \n${L.join("\n")}\n${F}\n`],
  [
    "Go string concatenation",
    `k := "${H}\\n" +\n${L.map((l) => `\t"${l}\\n" +`).join("\n")}\n\t"${F}\\n"\n`,
  ],
  [
    "C adjacent string literals",
    `char *k = "${H}\\n"\n${L.map((l) => `  "${l}\\n"`).join("\n")}\n  "${F}\\n";\n`,
  ],
  [
    "JS array join",
    `const k = ['${H}', ${L.map((l) => `'${l}'`).join(", ")}, '${F}'].join('\\n');\n`,
  ],
  ["one line, parts separated by spaces", `${H} ${L.join(" ")} ${F}\n`],
  ["JSON-escaped (service account)", `{"private_key": "${H}\\n${L.join("\\n")}\\n${F}\\n"}\n`],
  [
    "double-escaped (JSON inside a JSON string)",
    `{"inner": "{\\"k\\": \\"${H}\\\\n${L.join("\\\\n")}\\\\n${F}\\\\n\\"}"}\n`,
  ],
  ["CR-only line endings", `${H}\r${L.join("\r")}\r${F}\r`],
  ["# comment prefix", `# ${H}\n${indent("# ")}\n# ${F}\n`],
  ["> quote prefix", `> ${H}\n${indent("> ")}\n> ${F}\n`],
  ["wrapped at 40 columns", `${H}\n${lines("w40", 40, 4).join("\n")}\n${F}\n`],
  [
    "nine armor headers",
    `${H}\n${Array.from({ length: 9 }, (_, i) => `X-Header-${String(i)}: value ${String(i)}`).join("\n")}\n\n${L.join("\n")}\n${F}\n`,
  ],
  [
    "armor value over 200 characters with a backslash and parentheses",
    `${H}\nComment: (${"a b ".repeat(60)}) \\x\n\n${L.join("\n")}\n${F}\n`,
  ],
  ["two blank lines", `${H}\n\n\n${L.join("\n")}\n${F}\n`],
  ["one body line over 4096 characters", `${H}\n${chars("long", 5000)}\n${F}\n`],
  [
    "PGP block with a version header",
    `${armor("PGP PRIVATE KEY BLOCK")}\nVersion: GnuPG v2.0.22 (GNU/Linux)\n\n${L.join("\n")}\n=${chars("crc", 4)}\n${armor("PGP PRIVATE KEY BLOCK", true)}\n`,
  ],
  [
    "SSH2 with a Comment line, 70 columns",
    `${ssh2(false)}\nComment: "rsa-key-1"\n${lines("ssh2", 70, 4).join("\n")}\n${ssh2(true)}\n`,
  ],
  [
    "legacy encrypted PEM",
    `${H}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,${chars("iv", 32, "0123456789ABCDEF")}\n\n${L.join("\n")}\n${F}\n`,
  ],
];

/** 2048 is the spec window; 64 the minimum; 16 the shortest run that counts. */
export const NOT_KEYS: [string, string][] = [
  [
    "a parser constant",
    `const HEADER = "${H}";\nexport function isKey(pem) { return pem.includes(HEADER); }\n`,
  ],
  ["a startsWith check", `if (pem.startsWith("${H}")) return parsePrivateKeyFromPemText(pem);\n`],
  ["a README with header, ... and END", `${H}\n...\n${F}\n`],
  ["63 base64 characters before the END line", `${H}\n${chars("short", 63)}\n${F}\n`],
  ["64 characters only past the window", `${H}${" ".repeat(2048 - 63)}${chars("late", 64)}\n`],
  ["runs of 15 characters", `${H}\n${lines("r15", 15, 8).join("\n")}\n${F}\n`],
  ["63 characters, JSON-escaped", `{"k": "${H}\\n${chars("short", 63)}\\n${F}\\n"}\n`],
  [
    "63 characters, END, then other base64",
    `${H}\n${chars("short", 63)}\n${F}\n${chars("other", 80)}\n`,
  ],
  [
    "long identifiers after a header check",
    `if (pem.startsWith("${H}")) return parsePrivateKeyFromPemText(pem) ?? decodePrivateKeyMaterialFromText(pem) ?? readPrivateKeyMaterialFromString(pem);\n`,
  ],
  [
    "a header right before a certificate",
    `${H}\n${armor("CERTIFICATE")}\n${L.join("\n")}\n${armor("CERTIFICATE", true)}\n`,
  ],
  ["a public key", `${armor("PUBLIC KEY")}\n${L.join("\n")}\n${armor("PUBLIC KEY", true)}\n`],
  ["a certificate", `${armor("CERTIFICATE")}\n${L.join("\n")}\n${armor("CERTIFICATE", true)}\n`],
];

/** The boundary twins of the controls above: each one blocks. */
export const KEY_BOUNDARIES: [string, string][] = [
  ["64 base64 characters before the END line", `${H}\n${chars("short", 64)}\n${F}\n`],
  ["64 characters ending at the window edge", `${H}${" ".repeat(2048 - 64)}${chars("late", 64)}\n`],
  ["runs of 16 characters", `${H}\n${lines("r16", 16, 8).join("\n")}\n${F}\n`],
];
