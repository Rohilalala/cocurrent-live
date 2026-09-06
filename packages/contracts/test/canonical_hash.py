#!/usr/bin/env python3
"""Reference canonical hash used by the cross-language parity test.

Reads one JSON document on stdin and prints its canonical SHA-256. The encoding
must match packages/contracts/src/canonical.ts byte for byte; see
docs/CONTRACTS.md. Only stdlib is used so the check runs offline.
"""
import hashlib
import json
import sys


def canonical(value: object) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def main() -> int:
    value = json.loads(sys.stdin.read())
    text = canonical(value)
    sys.stdout.write(hashlib.sha256(text.encode("utf-8")).hexdigest())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
