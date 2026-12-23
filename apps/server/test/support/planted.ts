import { createHash } from "node:crypto";

/** Token-shaped test values, built at run time: no file here holds a credential-shaped literal. */
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function chars(label: string, n: number): string {
  let out = "";
  for (let i = 0; out.length < n; i += 1) {
    for (const byte of createHash("sha256").update(`${label}:${i}`).digest()) {
      out += ALNUM[byte % ALNUM.length];
    }
  }
  return `${out.slice(0, n - 1)}7`;
}

export const TOKEN = `ghp_${chars("cc021", 36)}`;
const armor = (label: string) => `${"-".repeat(5)}BEGIN ${label}${"-".repeat(5)}`;
export const BODY = chars("cc021-pem", 64);
/** A private key with real line breaks. */
export const PEM = `${armor("PRIVATE KEY")}\n${BODY}\n${chars("cc021-pem2", 40)}`;
/** The same key as a JSON file or a log line holds it: backslash-n, not a line break. */
export const PEM_ESCAPED = PEM.replaceAll("\n", "\\n");

/** Looks like each of the above and is none of them: all of this must be accepted. */
export const NEAR_MISS = [
  `ghp_${chars("short", 35)}`,
  `ghp_${"x".repeat(36)}`,
  `sk-ant-EXAMPLE${chars("example", 30)}`,
  `AKIA${"A2".repeat(7)}Q`,
  `${armor("PUBLIC KEY")}\n${chars("public", 64)}`,
  `${armor("PRIVATE KEY")}\n...`,
  "set GITHUB_TOKEN=${GITHUB_TOKEN} in your shell",
].join("\n");
