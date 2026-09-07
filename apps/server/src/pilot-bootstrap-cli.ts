import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { MIN_PASSWORD_CHARS, MAX_PASSWORD_CHARS, hashPassword } from "./pilot/crypto.js";
import { createPool } from "./pool.js";
import { migrate } from "./migrate.js";

/**
 * Create the first Product Admin for /pilot/v1.
 *
 *   COCURRENT_DATABASE_URL=postgresql://... node apps/server/dist/pilot-bootstrap-cli.js
 *
 * Interactive only. The password is read from the TTY WITHOUT ECHO and is never
 * accepted as an argument or an environment variable, because both are visible
 * in a process list and both end up in a shell history file. It is never
 * printed, never logged and never written anywhere but the scrypt hash.
 */

const USERNAME = /^[a-z0-9][a-z0-9._-]{2,63}$/;

/** Readline with an output stream we can silence for the password prompts. */
function createPrompt(): {
  ask: (question: string, secret: boolean) => Promise<string>;
  close: () => void;
} {
  let muted = false;
  const output = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      if (!muted) process.stdout.write(chunk);
      callback();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  return {
    ask: (question: string, secret: boolean) =>
      new Promise<string>((resolve) => {
        process.stdout.write(question);
        muted = secret;
        rl.question("", (answer) => {
          muted = false;
          if (secret) process.stdout.write("\n");
          resolve(answer);
        });
      }),
    close: () => {
      rl.close();
    },
  };
}

export async function main(): Promise<number> {
  const databaseUrl = process.env.COCURRENT_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === "") {
    process.stderr.write("COCURRENT_DATABASE_URL is required\n");
    return 2;
  }
  // A non-interactive run cannot read a password without echo, and the
  // alternatives all leak it. Refuse rather than fall back.
  if (!process.stdin.isTTY) {
    process.stderr.write("this command must be run interactively at a terminal\n");
    return 2;
  }

  const pool = createPool(databaseUrl);
  if (pool === null) {
    process.stderr.write("no database configured\n");
    return 2;
  }

  try {
    await migrate(pool);

    const existing = await pool.query<{ count: string }>(
      "SELECT count(*) AS count FROM pilot_users WHERE is_product_admin",
    );
    if (Number(existing.rows[0]?.count ?? "0") > 0) {
      process.stdout.write("a Product Admin already exists; nothing to do\n");
      return 0;
    }

    const prompt = createPrompt();
    try {
      const username = (await prompt.ask("admin username: ", false)).trim().toLowerCase();
      if (!USERNAME.test(username)) {
        process.stderr.write(
          "username must be 3-64 characters of a-z, 0-9, dot, dash, underscore\n",
        );
        return 2;
      }
      const displayName = (await prompt.ask("display name: ", false)).trim() || username;
      const password = await prompt.ask("password (not shown): ", true);
      if (password.length < MIN_PASSWORD_CHARS || password.length > MAX_PASSWORD_CHARS) {
        process.stderr.write(
          `password must be ${String(MIN_PASSWORD_CHARS)}-${String(MAX_PASSWORD_CHARS)} characters\n`,
        );
        return 2;
      }
      const confirm = await prompt.ask("confirm password (not shown): ", true);
      if (confirm !== password) {
        process.stderr.write("the passwords do not match\n");
        return 2;
      }

      await pool.query(
        `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
         VALUES ($1, $2, lower($2), $3, $4, true)`,
        [randomUUID(), username, displayName, await hashPassword(password)],
      );
      // The username is safe to echo; the password is not, and never is.
      process.stdout.write(`created Product Admin ${username}\n`);
      return 0;
    } finally {
      prompt.close();
    }
  } finally {
    await pool.end();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main()
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : "bootstrap failed"}\n`);
      process.exit(1);
    });
}
