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
/** A 64-character body (an Ed25519 key's size) with a / or + every 8 characters. */
const E = Array.from(
  { length: 8 },
  (_, i) => `${chars(`e ${String(i)}`, 7, B64.slice(0, 62))}${i % 2 === 0 ? "/" : "+"}`,
).join("");
/** `body` as a JSON string value with its / and + escaped as `slash` and `plus`. */
const escapeKey = (body: string, slash: string, plus: string) =>
  body.replaceAll("/", slash).replaceAll("+", plus);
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
    `${H}\n${Array.from({ length: 9 }, (_, i) => `X-Header-${String(i)}: value (${String(i)})`).join("\n")}\n\n${L.join("\n")}\n${F}\n`,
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
  [
    "legacy encrypted PEM on one line (line breaks turned into spaces)",
    `${H} Proc-Type: 4,ENCRYPTED DEK-Info: AES-128-CBC,${chars("iv", 32, "0123456789ABCDEF")}  ${L.join(" ")} ${F}\n`,
  ],
  [
    "JSON-escaped PGP block with a (GNU/Linux) version header",
    `{"key": "${armor("PGP PRIVATE KEY BLOCK")}\\nVersion: GnuPG v2.0.22 (GNU/Linux)\\n\\n${L.join("\\n")}\\n${armor("PGP PRIVATE KEY BLOCK", true)}\\n"}\n`,
  ],
  // The smallest real keys (Ed25519, X25519 PKCS#8) have 64 body characters: 60 + 4 at 60 columns.
  ["64-character body wrapped at 60 columns", `${H}\n${E.slice(0, 60)}\n${E.slice(60)}\n${F}\n`],
  [
    "64-character body, JSON with \\/ and \\u002B escapes (PHP, .NET)",
    `{"k": "${H}\\n${escapeKey(E, "\\/", "\\u002B")}\\n${F}\\n"}\n`,
  ],
  [
    "64-character body, JSON with \\u002f and \\u002b escapes",
    `{"k": "${H}\\n${escapeKey(E, "\\u002f", "\\u002b")}\\n${F}\\n"}\n`,
  ],
  [
    "Kotlin trimMargin | prefix",
    `val k = """\n    |${H}\n${indent("    |")}\n    |${F}\n""".trimMargin()\n`,
  ],
  ["C block comment * prefix", `/*\n * ${H}\n${indent(" * ")}\n * ${F}\n */\n`],
  ["INI ; comment prefix", `; ${H}\n${indent("; ")}\n; ${F}\n`],
  ["LaTeX or Erlang % comment prefix", `%% ${H}\n${indent("%% ")}\n%% ${F}\n`],
  [
    "UTF-8 no-break space indent",
    `\u00a0\u00a0${H}\n${indent("\u00a0\u00a0")}\n\u00a0\u00a0${F}\n`,
  ],
  ["XML &#10; entities", `<add key="k" value="${H}&#10;${L.join("&#10;")}&#10;${F}" />\n`],
  ["XML &#xD;&#xA; entities", `<Key>${H}&#xD;&#xA;${L.join("&#xD;&#xA;")}&#xD;&#xA;${F}</Key>\n`],
  ["XML &#13;&#10; entities", `<Key>${H}&#13;&#10;${L.join("&#13;&#10;")}&#13;&#10;${F}</Key>\n`],
  [
    "Markdown table cell with <br>",
    `| name | key |\n|---|---|\n| prod | ${H}<br>${L.join("<br>")}<br>${F} |\n`,
  ],
  ["HTML lines ending <br/>", `${H}<br/>\n${L.join("<br/>\n")}<br/>\n${F}\n`],
  [
    "PHP . concatenation",
    `$k = "${H}\\n" .\n${L.map((l) => `    "${l}\\n" .`).join("\n")}\n    "${F}\\n";\n`,
  ],
  [
    "PHP PHP_EOL concatenation",
    `$k = '${H}' . PHP_EOL .\n${L.map((l) => `    '${l}' . PHP_EOL .`).join("\n")}\n    '${F}';\n`,
  ],
  [
    "C# + Environment.NewLine +",
    `var k = "${H}" + Environment.NewLine +\n${L.map((l) => `    "${l}" + Environment.NewLine +`).join("\n")}\n    "${F}";\n`,
  ],
  [
    "VB & vbCrLf & _",
    `Dim k = "${H}" & vbCrLf & _\n${L.map((l) => `  "${l}" & vbCrLf & _`).join("\n")}\n  "${F}"\n`,
  ],
  [
    "SQL || chr(10) ||",
    `SELECT '${H}' || chr(10) ||\n${L.map((l) => `  '${l}' || chr(10) ||`).join("\n")}\n  '${F}';\n`,
  ],
];

/** 2048 is the spec window; 48 the minimum; 16 the shortest run that counts. */
export const NOT_KEYS: [string, string][] = [
  [
    "a parser constant",
    `const HEADER = "${H}";\nexport function isKey(pem) { return pem.includes(HEADER); }\n`,
  ],
  ["a startsWith check", `if (pem.startsWith("${H}")) return parsePrivateKeyFromPemText(pem);\n`],
  ["a README with header, ... and END", `${H}\n...\n${F}\n`],
  ["47 base64 characters before the END line", `${H}\n${chars("short", 47)}\n${F}\n`],
  ["48 characters only past the window", `${H}${" ".repeat(2048 - 47)}${chars("late", 48)}\n`],
  ["runs of 15 characters", `${H}\n${lines("r15", 15, 8).join("\n")}\n${F}\n`],
  ["runs of 15, JSON-escaped tabs between", `{"k": "${H}\\n${lines("r15", 15, 8).join("\\t")}"}\n`],
  ["runs of 15, JSON-escaped CRs between", `{"k": "${H}\\r${lines("r15", 15, 8).join("\\r")}"}\n`],
  ["47 characters, JSON-escaped", `{"k": "${H}\\n${chars("short", 47)}\\n${F}\\n"}\n`],
  [
    "47 characters, END, then other base64",
    `${H}\n${chars("short", 47)}\n${F}\n${chars("other", 80)}\n`,
  ],
  [
    "SSH2: 47 characters, its ---- END line, then other base64",
    `${ssh2(false)}\n${chars("short", 47)}\n${ssh2(true)}\n${chars("other", 80)}\n`,
  ],
  [
    "40 characters, padding as \\u003d, then other base64",
    `{"k": "${H}\\n${chars("short", 40)}\\u003d\\u003d\\n${chars("other", 40)}"}\n`,
  ],
  [
    "a Name: line with no space is not armor, so its ( ends the window",
    `${H}\nComment:(x)\n${L.join("\n")}\n${F}\n`,
  ],
  [
    "a PHP builder: header . chunk_split(...)",
    `$pem = "${H}" . "\\n" . chunk_split(base64_encode($derEncodedPrivateKeyBytes), 64, "\\n") . "${F}";\n`,
  ],
  [
    "a doc comment naming the header",
    `/**\n * Parses a key that starts with ${H}\n * @param pemEncodedPrivateKeyString theInputStringToParse\n */\n`,
  ],
  [
    "a VB concatenation of a header and a variable",
    `Dim k = "${H}" & vbCrLf & encodedPrivateKeyMaterialValue & vbCrLf & "${F}"\n`,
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
  ["48 base64 characters before the END line", `${H}\n${chars("short", 48)}\n${F}\n`],
  ["48 characters ending at the window edge", `${H}${" ".repeat(2048 - 48)}${chars("late", 48)}\n`],
  ["runs of 16 characters", `${H}\n${lines("r16", 16, 8).join("\n")}\n${F}\n`],
];
