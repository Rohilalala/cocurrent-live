#!/usr/bin/env python3
"""Validate captured snapshots against specs/protocol.schema.json#/$defs/Snapshot.

Proof-scoped: it validates the artifacts emitted by apps/companion/proof tests,
so the capture output is checked against the real contract rather than a local
copy of it. Run with the planning virtual environment interpreter.
"""
import json
import sys
from pathlib import Path

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[3]
SCHEMA = json.loads((ROOT / "specs/protocol.schema.json").read_text())


def main(paths):
    validator = Draft202012Validator({**SCHEMA, "$ref": "#/$defs/Snapshot"})
    report = {"scope": "COMPANION_PROOF_SNAPSHOT_SCHEMA_ONLY", "checked": [], "errors": []}
    if not paths:
        report["errors"].append("no snapshot files given")
    for raw in paths:
        path = Path(raw)
        if not path.is_file():
            report["errors"].append(f"missing snapshot file: {path}")
            continue
        snapshot = json.loads(path.read_text())
        problems = [
            f"{path.name}: {'/'.join(str(p) for p in e.path)}: {e.message}"
            for e in validator.iter_errors(snapshot)
        ]
        report["errors"].extend(problems)
        report["checked"].append({
            "file": path.name,
            "sessionId": snapshot.get("sessionId"),
            "files": len(snapshot.get("files", [])),
            "manifestHash": snapshot.get("manifestHash"),
            "valid": not problems,
        })

    # Negative control: a deletion carrying a digest must be rejected, so a pass
    # above cannot be an artefact of a permissive validator.
    bad = json.loads(Path(paths[0]).read_text()) if paths and Path(paths[0]).is_file() else None
    if bad is not None:
        bad["files"] = [{**bad["files"][0], "operation": "delete", "mode": "100640"}]
        control_rejected = bool(list(validator.iter_errors(bad)))
        report["negativeControlRejected"] = control_rejected
        if not control_rejected:
            report["errors"].append("negative control was accepted by the validator")

    report["allPassed"] = not report["errors"]
    print(json.dumps(report, indent=2))
    return 0 if report["allPassed"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
