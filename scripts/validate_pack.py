#!/usr/bin/env python3
"""Offline planning checks. Schema checker supports only this packet's keyword subset."""
from pathlib import Path
from datetime import datetime, timezone
import json
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
failures = []
checks = 0

def require(condition, message):
    global checks
    checks += 1
    if not condition:
        failures.append(message)

def read_json(relative):
    return json.loads((ROOT / relative).read_text())

def matches(value, schema, root):
    errors = []
    if "$ref" in schema:
        name = schema["$ref"].split("/")[-1]
        return matches(value, root["$defs"][name], root)
    if "anyOf" in schema and not any(not matches(value, s, root) for s in schema["anyOf"]):
        errors.append("anyOf")
    if "oneOf" in schema and sum(not matches(value, s, root) for s in schema["oneOf"]) != 1:
        errors.append("oneOf")
    if "const" in schema and (type(value) is not type(schema["const"]) or value != schema["const"]):
        errors.append("const")
    if "enum" in schema and value not in schema["enum"]:
        errors.append("enum")
    kind = schema.get("type")
    types = {
        "object": lambda x: isinstance(x, dict),
        "array": lambda x: isinstance(x, list),
        "string": lambda x: isinstance(x, str),
        "integer": lambda x: isinstance(x, int) and not isinstance(x, bool),
        "boolean": lambda x: isinstance(x, bool),
        "null": lambda x: x is None,
    }
    if kind and not types[kind](value):
        return errors + ["type"]
    if isinstance(value, dict) and kind == "object":
        props = schema.get("properties", {})
        errors += ["required"] if any(k not in value for k in schema.get("required", [])) else []
        if schema.get("additionalProperties") is False and any(k not in props for k in value):
            errors.append("additionalProperties")
        for key, item in value.items():
            if key in props:
                errors += matches(item, props[key], root)
    if isinstance(value, list) and kind == "array":
        if len(value) > schema.get("maxItems", float("inf")):
            errors.append("maxItems")
        for item in value:
            errors += matches(item, schema["items"], root)
    if isinstance(value, str):
        if len(value) > schema.get("maxLength", float("inf")) or len(value) < schema.get("minLength", 0):
            errors.append("length")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errors.append("pattern")
        if schema.get("format") == "date-time":
            try:
                if not re.match(r"^\d{4}-\d{2}-\d{2}T", value):
                    raise ValueError()
                parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    raise ValueError()
            except ValueError:
                errors.append("format")
    if isinstance(value, int) and not isinstance(value, bool):
        if value < schema.get("minimum", -float("inf")) or value > schema.get("maximum", float("inf")):
            errors.append("range")
    return errors

def walk_schema(schema, root):
    allowed = {"$schema", "$defs", "$ref", "title", "type", "properties", "required",
               "additionalProperties", "items", "maxItems", "maxLength", "minLength",
               "pattern", "format", "minimum", "maximum", "const", "enum", "anyOf", "oneOf"}
    require(set(schema).issubset(allowed), "Unsupported schema keyword: " + str(set(schema) - allowed))
    if "$ref" in schema:
        require(schema["$ref"].startswith("#/$defs/"), "Unexpected internal ref")
        require(schema["$ref"].split("/")[-1] in root.get("$defs", {}), "Missing schema ref")
    for key in ("properties", "$defs"):
        for child in schema.get(key, {}).values():
            walk_schema(child, root)
    if "items" in schema:
        walk_schema(schema["items"], root)
    for key in ("anyOf", "oneOf"):
        for child in schema.get(key, []):
            walk_schema(child, root)

def main():
    markdown = sorted(ROOT.rglob("*.md"))
    markdown = [p for p in markdown if ".git" not in p.parts]
    required = ["START-HERE.md", "docs/PRD.md", "docs/SYSTEM-DESIGN.md", "docs/CONTRACTS.md",
                "docs/TEST-PLAN.md", "docs/SOURCE-AUDIT.md", "coordination/PROTOCOL.md",
                "specs/openapi.json", "specs/agent-report.schema.json"]
    for rel in required:
        require((ROOT / rel).is_file(), "Missing required file: " + rel)
    for p in markdown:
        body = p.read_text()
        require(not re.search(r"^(<{7}|={7}|>{7})( |$)", body, re.M), "Conflict marker: " + str(p))
        require(not any(line.rstrip() != line for line in body.splitlines()), "Trailing whitespace: " + str(p))
        for url in re.findall(r"\[[^\]]*\]\(([^)]+)\)", body):
            if re.match(r"^[a-z]+://", url) or url.startswith("#"):
                continue
            target = url.split("#")[0]
            require((p.parent / target).exists(), "Broken link: " + str(p.relative_to(ROOT)) + " -> " + target)
    json_files = sorted(ROOT.rglob("*.json"))
    for p in json_files:
        if ".git" not in p.parts:
            try:
                json.loads(p.read_text())
            except (ValueError, UnicodeError) as exc:
                require(False, "Invalid JSON: " + str(p) + ": " + str(exc))

    backlog = read_json("coordination/BACKLOG.json")["tasks"]
    ids = [t["id"] for t in backlog]
    require(len(ids) == len(set(ids)) == 15, "Expected 15 unique tickets")
    state = read_json("coordination/STATE.json")
    agents = {a["id"] for a in state["agents"]}
    require(len(agents) == 5, "Expected five unique agents")
    test_text = (ROOT / "docs/TEST-PLAN.md").read_text()
    test_ids = set(re.findall(r"\| (T-\d\d) \|", test_text))
    require(len(test_ids) == 30, "Expected 30 test matrix cases")
    graph = {t["id"]: t["dependsOn"] for t in backlog}
    def visit(ticket, stack):
        require(ticket not in stack, "Dependency cycle: " + ticket)
        if ticket in stack:
            return
        for dep in graph[ticket]:
            if dep in graph:
                visit(dep, stack + [ticket])
    for task in backlog:
        require(task["owner"] in agents, "Unknown owner: " + task["id"])
        require(set(task["dependsOn"]).issubset(ids), "Unknown dependency: " + task["id"])
        require(set(task["tests"]).issubset(test_ids), "Unknown test ID: " + task["id"])
        require((ROOT / "prompts" / (task["owner"] + "-W" + str(task["wave"]) + ".md")).is_file(), "Missing prompt")
        for path in task["paths"]:
            require((ROOT / path / "AGENTS.md").is_file(), "Missing owner directory guide: " + path)
        visit(task["id"], [])
    schema = read_json("specs/protocol.schema.json")
    report = read_json("specs/agent-report.schema.json")
    walk_schema(schema, schema)
    walk_schema(report, report)
    snap = read_json("specs/examples/snapshot.json")
    event = read_json("specs/examples/event.json")
    sample_report = read_json("specs/examples/agent-report.json")
    require(not matches(snap, schema["$defs"]["Snapshot"], schema), "Snapshot example fails schema")
    require(not matches(event, schema["$defs"]["EventEnvelope"], schema), "Event example fails schema")
    require(not matches(sample_report, report, report), "Agent report example fails schema")
    paths = [e["path"] for e in snap["entries"]]
    require(paths == sorted(set(paths)), "Snapshot fixture paths must be unique and sorted")
    negative = dict(snap, revision=-1)
    require(bool(matches(negative, schema["$defs"]["Snapshot"], schema)), "Negative revision accepted")
    negative = dict(snap, unexpected=True)
    require(bool(matches(negative, schema["$defs"]["Snapshot"], schema)), "Unknown field accepted")
    negative = dict(event, seq=12)
    require(bool(matches(negative, schema["$defs"]["EventEnvelope"], schema)), "Numeric cursor accepted")
    negative = dict(sample_report, agentId="unknown")
    require(bool(matches(negative, report, report)), "Unknown report agent accepted")
    api = read_json("specs/openapi.json")
    def refs(value):
        if isinstance(value, dict):
            for key, child in value.items():
                if key == "$ref":
                    require(child.startswith("./protocol.schema.json#/$defs/"), "Unexpected OpenAPI ref")
                    require(child.split("/")[-1] in schema["$defs"], "Missing OpenAPI schema")
                else:
                    refs(child)
        elif isinstance(value, list):
            for child in value:
                refs(child)
    refs(api)
    operations = sum(len(methods) for methods in api["paths"].values())
    require(operations == 19, "Expected 19 HTTP operations")
    for path, methods in api["paths"].items():
        for method, op in methods.items():
            require(bool(op["security"]) or path == "/health", "Unauthenticated product endpoint")
    result = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "classification": "PLANNING_INTEGRITY_ONLY",
        "checks": checks, "failures": failures,
        "markdownFiles": len(markdown), "jsonFiles": len(json_files),
        "tickets": len(ids), "agents": len(agents), "httpOperations": operations,
        "schemaValidation": "Explicit packet-keyword subset; full Draft 2020-12 engine is a FND-01 requirement.",
        "productTestsRun": False,
    }
    (ROOT / "evidence/pack-validation.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result, indent=2))
    return 1 if failures else 0

if __name__ == "__main__":
    sys.exit(main())
