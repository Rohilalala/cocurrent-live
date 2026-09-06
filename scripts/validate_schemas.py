#!/usr/bin/env python3
"""Independent Draft 2020-12 validation. Requires jsonschema and rfc3339-validator."""
from pathlib import Path
from datetime import datetime, timezone
import argparse
import copy
import importlib.metadata
import json
import sys

ROOT = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("--dependency-dir")
args = parser.parse_args()
if args.dependency_dir:
    sys.path.insert(0, str(Path(args.dependency_dir).resolve()))
from jsonschema import Draft202012Validator, FormatChecker

schema = json.loads((ROOT / "specs/protocol.schema.json").read_text())
report = json.loads((ROOT / "specs/agent-report.schema.json").read_text())
Draft202012Validator.check_schema(schema)
Draft202012Validator.check_schema(report)
checker = FormatChecker()
assert "date-time" in checker.checkers, "Install rfc3339-validator before claiming date-time validation"
def validator(name):
    root = dict(schema)
    root["$ref"] = "#/$defs/" + name
    return Draft202012Validator(root, format_checker=checker)

results = []
for name, filename in [("Snapshot", "snapshot.json"), ("EventEnvelope", "event.json")]:
    data = json.loads((ROOT / "specs/examples" / filename).read_text())
    validator(name).validate(data)
    results.append({"case": filename, "outcome": "passed"})
example_report = json.loads((ROOT / "specs/examples/agent-report.json").read_text())
report_validator = Draft202012Validator(report, format_checker=checker)
report_validator.validate(example_report)
results.append({"case": "agent-report.json", "outcome": "passed"})
snapshot = json.loads((ROOT / "specs/examples/snapshot.json").read_text())
event = json.loads((ROOT / "specs/examples/event.json").read_text())
negatives = [
    ("negative revision", "Snapshot", dict(snapshot, revision=-1)),
    ("unknown field", "Snapshot", dict(snapshot, unexpected=True)),
    ("numeric event cursor", "EventEnvelope", dict(event, seq=12)),
    ("impossible timestamp", "Snapshot", dict(snapshot, capturedAt="2026-02-31T00:00:00Z")),
]
for bad_path in ("/etc/passwd", "../outside.ts", "a/../outside.ts", "a\\outside.ts", "a\nb.ts"):
    data = copy.deepcopy(snapshot)
    data["entries"][0]["path"] = bad_path
    negatives.append(("unsafe path shape " + repr(bad_path), "Snapshot", data))
for label, name, data in negatives:
    if not list(validator(name).iter_errors(data)):
        raise AssertionError("Negative fixture accepted: " + label)
    results.append({"case": label, "outcome": "rejected_as_expected"})
if not list(report_validator.iter_errors(dict(example_report, agentId="unknown"))):
    raise AssertionError("Unknown agent accepted")
results.append({"case": "unknown report agent", "outcome": "rejected_as_expected"})
api = json.loads((ROOT / "specs/openapi.json").read_text())
operation_ids = [v["operationId"] for p in api["paths"].values() for v in p.values()]
assert len(operation_ids) == len(set(operation_ids)) == 19
result = {
    "generatedAt": datetime.now(timezone.utc).isoformat(),
    "validator": "jsonschema " + importlib.metadata.version("jsonschema"),
    "dialect": "Draft 2020-12 with FormatChecker",
    "schemaDocumentsValid": 2,
    "cases": results,
    "scope": "Contract schemas and examples, not product runtime validation or full OpenAPI meta-schema validation",
    "productTestsRun": False,
}
(ROOT / "evidence/schema-validation.json").write_text(json.dumps(result, indent=2) + "\n")
print(json.dumps({"schemaDocuments": 2, "fixtureCases": len(results), "failures": 0}, indent=2))
