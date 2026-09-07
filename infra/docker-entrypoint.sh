#!/bin/sh
# Assemble COCURRENT_DATABASE_URL from its parts plus a password read at START
# time from a mounted secret file.
#
# The password therefore exists only in the operator's host file and in this
# process's memory: not in a Compose file, not in `docker compose config`, not
# in an image layer, and not in `docker inspect`'s environment.
#
# An explicit COCURRENT_DATABASE_URL still wins, so a developer can point the
# same image at another database without a secret file.
set -eu

if [ -z "${COCURRENT_DATABASE_URL:-}" ] && [ -n "${COCURRENT_DATABASE_PASSWORD_FILE:-}" ]; then
  if [ ! -r "${COCURRENT_DATABASE_PASSWORD_FILE}" ]; then
    echo "COCURRENT_DATABASE_PASSWORD_FILE is not readable: ${COCURRENT_DATABASE_PASSWORD_FILE}" >&2
    exit 2
  fi
  # Node, not shell, does the percent-encoding: a password containing @ : / ? #
  # or a non-ASCII character would otherwise build a URL that parses wrong.
  COCURRENT_DATABASE_URL="$(node -e '
    const { readFileSync } = require("node:fs");
    const env = process.env;
    const need = (name) => {
      const value = env[name];
      if (value === undefined || value === "") {
        process.stderr.write(name + " is required when COCURRENT_DATABASE_PASSWORD_FILE is set\n");
        process.exit(2);
      }
      return value;
    };
    const password = readFileSync(need("COCURRENT_DATABASE_PASSWORD_FILE"), "utf8").replace(/\r?\n+$/, "");
    if (password === "") {
      process.stderr.write("the database password file is empty\n");
      process.exit(2);
    }
    const e = encodeURIComponent;
    process.stdout.write(
      "postgresql://" + e(need("COCURRENT_DATABASE_USER")) + ":" + e(password) +
      "@" + need("COCURRENT_DATABASE_HOST") + ":" + need("COCURRENT_DATABASE_PORT") +
      "/" + e(need("COCURRENT_DATABASE_NAME"))
    );
  ')"
  export COCURRENT_DATABASE_URL
fi

exec "$@"
