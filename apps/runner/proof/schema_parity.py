#!/usr/bin/env python3
"""Parity gate for the PROOF-ONLY Snapshot validator in apps/runner/proof/schema.mjs.

The proof validator interprets the authoritative specs/protocol.schema.json so
the runner can refuse schema-invalid snapshots before FND-01 lands a shared
TypeScript validator. This script proves that interpretation agrees with the
real Draft 2020-12 validator over the shared fixture corpus.

Run with this worktree's own .venv-planning interpreter.
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from jsonschema import Draft202012Validator

PROOF_DIR = Path(__file__).resolve().parent
ROOT = PROOF_DIR.parents[2]
SCHEMA_PATH = ROOT / "specs/protocol.schema.json"


def main():
    schema = json.loads(SCHEMA_PATH.read_text())
    validator = Draft202012Validator({**schema, "$ref": "#/$defs/Snapshot"})

    with tempfile.TemporaryDirectory() as tmp:
        emitted = Path(tmp) / "fixtures.json"
        proc = subprocess.run(
            ["node", str(PROOF_DIR / "emit_schema_fixtures.mjs"), str(emitted)],
            cwd=ROOT, capture_output=True, text=True, timeout=120, check=False,
        )
        if proc.returncode != 0:
            print(json.dumps({"allPassed": False,
                              "errors": [f"fixture emit failed: {proc.stderr[:500]}"]}, indent=2))
            return 1
        corpus = json.loads(emitted.read_text())

    report = {
        "scope": "RUNNER_PROOF_SCHEMA_PARITY_ONLY",
        "schema": str(SCHEMA_PATH.relative_to(ROOT)),
        "definition": corpus["definition"],
        "compared": 0,
        "agreements": 0,
        "recordedDivergences": [],
        "errors": [],
    }

    for fixture in corpus["fixtures"]:
        python_valid = not list(validator.iter_errors(fixture["snapshot"]))
        js_valid = fixture["jsValid"]
        report["compared"] += 1

        # The declared expectation must match the REAL validator, so a fixture
        # cannot drift into asserting whatever the proof happens to do.
        if fixture["knownDivergence"] is None and python_valid != fixture["expectValid"]:
            report["errors"].append(
                f"{fixture['name']}: real schema says valid={python_valid}, "
                f"fixture declares expectValid={fixture['expectValid']}"
            )

        if js_valid == python_valid:
            report["agreements"] += 1
            if fixture["knownDivergence"] is not None:
                report["errors"].append(
                    f"{fixture['name']}: declared a known divergence but the two validators agreed; "
                    "remove the marker or fix the fixture"
                )
            continue

        # They disagree. That is acceptable ONLY where it is declared in advance
        # AND the proof validator is the stricter of the two: the runner must
        # never accept something the real schema rejects.
        if fixture["knownDivergence"] is None:
            report["errors"].append(
                f"{fixture['name']}: undeclared divergence, proof valid={js_valid}, real valid={python_valid}"
            )
        elif js_valid and not python_valid:
            report["errors"].append(
                f"{fixture['name']}: proof validator is MORE permissive than the real schema; refused"
            )
        else:
            report["recordedDivergences"].append({
                "fixture": fixture["name"],
                "reason": fixture["knownDivergence"],
                "proofValid": js_valid,
                "realValid": python_valid,
                "direction": "proof validator is stricter",
            })

    # A parity run that compared nothing proves nothing.
    if report["compared"] < 20:
        report["errors"].append(f"corpus too small to be meaningful: {report['compared']}")

    report["allPassed"] = not report["errors"]
    print(json.dumps(report, indent=2))
    return 0 if report["allPassed"] else 1


if __name__ == "__main__":
    sys.exit(main())
