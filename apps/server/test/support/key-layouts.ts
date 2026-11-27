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
/** 64 characters with only a / (S) or only a + (P) every 8 characters. */
const S = E.replaceAll("+", "/");
const P = E.replaceAll("/", "+");
const escapeKey = (body: string, slash: string, plus: string) =>
  body.replaceAll("/", slash).replaceAll("+", plus);
const ssh2 = (end: boolean) =>
  `${"-".repeat(4)} ${end ? "END" : "BEGIN"} SSH2 ENCRYPTED PRIVATE KEY ${"-".repeat(4)}`;

export const KEY_LAYOUTS: [string, string][] = [
  [
    "64-character body wrapped at 49 columns (a 15-character last line)",
    `${H}\n${E.slice(0, 49)}\n${E.slice(49)}\n${F}\n`,
  ],
  [
    "64-character body wrapped at 63 columns (a 1-character last line)",
    `${H}\n${E.slice(0, 63)}\n${E.slice(63)}\n${F}\n`,
  ],
  [
    "64-character body, a + every 8 characters, JSON \\u002b",
    `{"k": "${H}\\n${escapeKey(P, "/", "\\u002b")}\\n${F}\\n"}\n`,
  ],
  ["a single UTF-8 no-break space indent", `\u00a0${H}\n${indent("\u00a0")}\n\u00a0${F}\n`],
  ["a quoted C block comment (> * )", `> /*\n> * ${H}\n${indent("> * ")}\n> * ${F}\n> */\n`],
  ["a commented C block comment (# * )", `# /*\n# * ${H}\n${indent("# * ")}\n# * ${F}\n# */\n`],
  [
    "VB & Chr(13) & Chr(10) &",
    `k = "${H}" & Chr(13) & Chr(10) & ${L.map((l) => `"${l}" & Chr(13) & Chr(10) & `).join("")}"${F}"\n`,
  ],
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
    "T-SQL + CHAR(13) + CHAR(10) +",
    `SELECT '${H}' + CHAR(13) + CHAR(10) +\n${L.map((l) => `  '${l}' + CHAR(13) + CHAR(10) +`).join("\n")}\n  '${F}';\n`,
  ],
  [
    "XML &#xd;&#xa; entities, lower case",
    `<Key>${H}&#xd;&#xa;${L.join("&#xd;&#xa;")}&#xd;&#xa;${F}</Key>\n`,
  ],
  ["HTML lines ending <BR />", `${H}<BR />\n${L.join("<BR />\n")}<BR />\n${F}\n`],
  [
    "64-character body, JSON with \\u002F and \\u002B escapes",
    `{"k": "${H}\\n${escapeKey(E, "\\u002F", "\\u002B")}\\n${F}\\n"}\n`,
  ],
  [
    "64-character body wrapped at 60 in Java + concatenation",
    `String k = "${H}\\n" +\n    "${E.slice(0, 60)}\\n" +\n    "${E.slice(60)}\\n" +\n    "${F}\\n";\n`,
  ],
  [
    "legacy encrypted PEM in PHP PHP_EOL concatenation",
    `$k = '${H}' . PHP_EOL . 'Proc-Type: 4,ENCRYPTED' . PHP_EOL . 'DEK-Info: AES-128-CBC,${chars("iv", 32, "0123456789ABCDEF")}' . PHP_EOL . PHP_EOL .\n${L.map((l) => `    '${l}' . PHP_EOL .`).join("\n")}\n    '${F}';\n`,
  ],
  [
    "JSON-escaped ; comment-prefixed lines, 32 columns",
    `{"k": "; ${H}\\n${lines("semi", 32, 6)
      .map((l) => `; ${l}`)
      .join("\\n")}\\n; ${F}"}\n`,
  ],
  [
    "64-character body wrapped at 60 in a JS array join",
    `const k = ['${H}', '${E.slice(0, 60)}', '${E.slice(60)}', '${F}'].join('\\n');\n`,
  ],
  [
    "64-character body, a / every 8 characters, JSON \\u002F",
    `{"k": "${H}\\n${escapeKey(S, "\\u002F", "+")}\\n${F}\\n"}\n`,
  ],
  [
    "64-character body, a + every 8 characters, JSON \\u002B",
    `{"k": "${H}\\n${escapeKey(P, "/", "\\u002B")}\\n${F}\\n"}\n`,
  ],
  [
    "an armor header with a 15-character word, then parentheses",
    `${H}\nComment: ${chars("w15", 15, B64.slice(0, 62))} (x)\n${L.join("\n")}\n${F}\n`,
  ],
  ["tab-indented C block comment", `\t/*\n\t * ${H}\n${indent("\t * ")}\n\t * ${F}\n\t */\n`],
  [
    "Kotlin margin strings joined with +",
    `val k = ("|${H}" +\n${L.map((l) => `    "|${l}" +`).join("\n")}\n    "|${F}").trimMargin()\n`,
  ],
  // A trailing comment on a line is ignored (# and > do not end the window, as before).
  [
    "Python implicit concatenation, a comment on the header line",
    `KEY = (\n    "${H}\\n"  # generated for tests only\n${L.map((l) => `    "${l}\\n"`).join("\n")}\n    "${F}\\n"\n)\n`,
  ],
  [
    "Ruby concatenation, a comment on the header line",
    `KEY = "${H}\\n" \\ # test key\n${L.map((l) => `  "${l}\\n" \\`).join("\n")}\n  "${F}\\n"\n`,
  ],
  [
    "YAML double-quoted, a comment after the header",
    `key: "${H}\\n\\  # pem\n${L.map((l) => `  ${l}\\n\\`).join("\n")}\n  ${F}"\n`,
  ],
  [
    "quoted lines each with a trailing # comment",
    `KEY = [\n  "${H}",  # header\n${L.map((l, i) => `  "${l}",  # line ${String(i)}`).join("\n")}\n  "${F}",\n]\n`,
  ],
];

/** 2048 is the spec window; 64 the minimum; 16 the shortest run that counts. */
export const NOT_KEYS: [string, string][] = [
  [
    "47 and 16 characters before the END line",
    `${H}\n${chars("w47", 47)}\n${chars("w16b", 16)}\n${F}\n`,
  ],
  [
    "an ssh-rsa public key in a # comment after a header",
    `# private: ${H}\n# public:  ssh-rsa ${chars("ssh-rsa", 372)} me@box\n`,
  ],
  [
    "a parser constant",
    `const HEADER = "${H}";\nexport function isKey(pem) { return pem.includes(HEADER); }\n`,
  ],
  ["a startsWith check", `if (pem.startsWith("${H}")) return parsePrivateKeyFromPemText(pem);\n`],
  ["a README with header, ... and END", `${H}\n...\n${F}\n`],
  ["63 base64 characters before the END line", `${H}\n${chars("short", 63)}\n${F}\n`],
  ["64 characters only past the window", `${H}${" ".repeat(2048 - 63)}${chars("late", 64)}\n`],
  [
    "60 and 3 characters before the END line",
    `${H}\n${chars("w60", 60)}\n${chars("w3", 3)}\n${F}\n`,
  ],
  [
    "60 and 4 characters, then ... (no END line)",
    `${H}\n${chars("w60", 60)}\n${chars("w4", 4)}\n...\n`,
  ],
  [
    "a documentation key: 59 characters, ..., 7 characters, END",
    `${H}\n${chars("doc59", 59)}...${chars("doc7", 7)}\n${F}\n`,
  ],
  [
    "a mid-line Name: is not an armor header, so its ( ends the window",
    `${H}\nsee notes: (internal)\n${L.join("\n")}\n${F}\n`,
  ],
  ["55 characters, padding, END (a test fixture)", `${H}\n${chars("fake55", 55)}=\n${F}\n`],
  [
    "a sha224 digest after a header",
    `{"${H}", "${createHash("sha224").update("a").digest("hex")}"},\n`,
  ],
  [
    "a YAML sha256: field after a header",
    `begin: "${H}"\nsha256: ${createHash("sha256").update("b").digest("hex")}\n`,
  ],
  [
    "quoted Markdown table cells",
    `| "${H}" | "PrivateKeyInfoStructure" | "UnencryptedPkcs8Format" |\n| "PublicKeyInfoStructure" | "SubjectPublicKeyInfoFormat" | "x" |\n`,
  ],
  [
    "identifiers between <br> after a header",
    `<p>${H}<br>PrivateKeyInfoStructure<br>EncryptedPrivateKeyInfoStructure<br></p>\n`,
  ],
  [
    "runs of 15 separated by UTF-8 no-break spaces",
    `${H}\n${lines("nb15", 15, 8).join("\u00a0")}\n${F}\n`,
  ],
  ["63 characters, JSON-escaped", `{"k": "${H}\\n${chars("short", 63)}\\n${F}\\n"}\n`],
  ["runs of 15 characters", `${H}\n${lines("r15", 15, 8).join("\n")}\n${F}\n`],
  ["runs of 15, JSON-escaped tabs between", `{"k": "${H}\\n${lines("r15", 15, 8).join("\\t")}"}\n`],
  ["runs of 15, JSON-escaped CRs between", `{"k": "${H}\\r${lines("r15", 15, 8).join("\\r")}"}\n`],
  [
    "63 characters, END, then other base64",
    `${H}\n${chars("short", 63)}\n${F}\n${chars("other", 80)}\n`,
  ],
  [
    "SSH2: 63 characters, its ---- END line, then other base64",
    `${ssh2(false)}\n${chars("short", 63)}\n${ssh2(true)}\n${chars("other", 80)}\n`,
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
  ["64 base64 characters before the END line", `${H}\n${chars("short", 64)}\n${F}\n`],
  ["64 characters ending at the window edge", `${H}${" ".repeat(2048 - 64)}${chars("late", 64)}\n`],
  [
    "60 and 4 characters before the END line",
    `${H}\n${chars("w60", 60)}\n${chars("w4", 4)}\n${F}\n`,
  ],
  [
    "48 and 16 characters before the END line",
    `${H}\n${chars("w48", 48)}\n${chars("w16", 16)}\n${F}\n`,
  ],
  ["runs of 16 characters", `${H}\n${lines("r16", 16, 8).join("\n")}\n${F}\n`],
];

/**
 * Shapes the rule deliberately does not catch (docs/SECURITY.md limits), none of which uat catches
 * either: pinned so a change in either direction is a reviewed one.
 */
export const KNOWN_MISSES: [string, string][] = [
  [
    "a JS array of PEM lines with an armor header",
    `const k = ['${H}', 'Comment: test (x)', ${L.map((l) => `'${l}'`).join(", ")}, '${F}'].join('\\n');\n`,
  ],
  [
    "VB & vbCrLf & _",
    `Dim k = "${H}" & vbCrLf & _\n${L.map((l) => `  "${l}" & vbCrLf & _`).join("\n")}\n  "${F}"\n`,
  ],
  [
    "PGP block on one line, with Version and Comment headers",
    `${armor("PGP PRIVATE KEY BLOCK")} Version: GnuPG v2 Comment: test key  ${L.join(" ")} =${chars("crc1", 4)} ${armor("PGP PRIVATE KEY BLOCK", true)}\n`,
  ],
  [
    "SSH2 key on one line, with a Comment header",
    `${ssh2(false)} Comment: "rsa-key-1" ${lines("ssh2 one", 70, 4).join(" ")} ${ssh2(true)}\n`,
  ],
  [
    "legacy encrypted PEM on one line (line breaks turned into spaces)",
    `${H} Proc-Type: 4,ENCRYPTED DEK-Info: AES-128-CBC,${chars("iv", 32, "0123456789ABCDEF")}  ${L.join(" ")} ${F}\n`,
  ],
  [
    "one line, an armor header, 16-character parts",
    `${H} Comment: test ${lines("p16", 16, 4).join(" ")} ${F}\n`,
  ],
  ["LaTeX or Erlang % comment prefix", `%% ${H}\n${indent("%% ")}\n%% ${F}\n`],
  [
    "SQL || chr(10) || concatenation",
    `SELECT '${H}' || chr(10) ||\n${L.map((l) => `  '${l}' || chr(10) ||`).join("\n")}\n  '${F}';\n`,
  ],
  ["URL-encoded, lines joined with %0A", `key=${H}%0A${L.join("%0A")}%0A${F}\n`],
  ["flattened: line breaks removed", `KEY=${H}${L.join("")}${F}\n`],
  ["wrapped at 12 columns", `${H}\n${(L.join("").match(/.{1,12}/g) ?? []).join("\n")}\n${F}\n`],
  [
    "wrapped at 12 columns in JSON with + and / as unicode escapes",
    `{"k": "${H}\\n${(L.join("").match(/.{1,12}/g) ?? []).map((l) => escapeKey(l, "\\u002F", "\\u002B")).join("\\n")}\\n${F}\\n"}\n`,
  ],
];

/** Known false positives (docs/SECURITY.md): text that is not a key but blocks, pinned the same way. */
export const KNOWN_FALSE_POSITIVES: [string, string][] = [
  // Since this change only (uat passes these): a decode step lets long identifiers count.
  [
    "three long identifiers on Javadoc * lines after a header",
    `/**\n * Loads a key that begins with ${H}\n * then calls PrivateKeyInfoStructureLoader\n * and EncryptedPrivateKeyInfoValidator\n * or OneAsymmetricKeyPackageReader\n */\n`,
  ],
  [
    "three long identifiers on INI ; lines after a header",
    `; key must begin with ${H}\n; PrivateKeyFileLocationOnDisk\n; CertificateChainFileLocationOnDisk\n; IntermediateAuthorityBundlePath\n`,
  ],
  [
    "a PHP . concatenation of long identifiers after a header",
    `$s = "${H}" . "PrivateKeyInfoStructureLoader" . "EncryptedPrivateKeyInfoValidator" . "OneAsymmetricKeyPackage";\n`,
  ],
  [
    "long identifiers between <br> after a header",
    `<p>${H}<br>PrivateKeyInfoStructureLoader<br>EncryptedPrivateKeyInfoValidator<br>OneAsymmetricKeyPackage</p>\n`,
  ],
  [
    "long identifiers between &#10; after a header",
    `<doc>${H}&#10;PrivateKeyInfoStructureLoader&#10;EncryptedPrivateKeyInfoValidator&#10;OneAsymmetricKeyPackage</doc>\n`,
  ],
  // Blocking on uat as well.
  [
    "a sha256 digest after a header",
    `{"${H}", "${createHash("sha256").update("a").digest("hex")}"},\n`,
  ],
  [
    "three long identifiers after a header",
    `The file begins with ${H} followed by PrivateKeyInfoStructure, EncryptedPrivateKeyInfo, OneAsymmetricKeyPackage\n`,
  ],
];
