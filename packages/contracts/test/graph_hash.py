#!/usr/bin/env python3
"""Independent Python expression of the graph-content-identity decision, v1.

Reads one requirements graph on stdin and prints "<utf8 bytes> <sha256>".

This was written from Coordinator 1's decision text, NOT from
packages/contracts/src/graph.ts, and it is what produced the literal byte counts
and digests recorded in src/fixtures.ts. Keeping a second expression of the rules
in another language is the point: a fixture whose expected value comes from the
helper under test only proves the helper agrees with itself.

Python compares str by Unicode code point and json.dumps(sort_keys=True) sorts
keys the same way, so no explicit comparator is needed here — which is exactly
the property the TypeScript side has to reproduce by hand.

Only stdlib is used, so the check runs offline. This file is test-only.
"""
import hashlib
import json
import sys


class GraphIdentityError(Exception):
    pass


def ordered_set(values: list, where: str) -> list:
    seen = set()
    for value in values:
        if value in seen:
            raise GraphIdentityError(f"{where} repeats {value!r}")
        seen.add(value)
    return sorted(values)


def ordered_by_id(items: list, where: str) -> list:
    seen = set()
    for item in items:
        if item["id"] in seen:
            raise GraphIdentityError(f"{where} declares id {item['id']} more than once")
        seen.add(item["id"])
    return sorted(items, key=lambda i: i["id"])


def pre_image_object(graph: dict) -> dict:
    """Every content field except the top-level baseRevision, normalized."""
    content = {k: v for k, v in graph.items() if k != "baseRevision"}

    content["sources"] = ordered_by_id(graph["sources"], "sources")

    nodes = []
    for node in ordered_by_id(graph["nodes"], "nodes"):
        copy = dict(node)
        copy["sourceRefs"] = ordered_set(node["sourceRefs"], f"node {node['id']} sourceRefs")
        copy["paths"] = ordered_set(node["paths"], f"node {node['id']} paths")
        copy["tags"] = ordered_set(node["tags"], f"node {node['id']} tags")
        copy["details"] = dict(node["details"])
        nodes.append(copy)
    content["nodes"] = nodes

    seen_edges = set()
    edges = []
    for edge in graph["edges"]:
        triple = (edge["from"], edge["type"], edge["to"])
        if triple in seen_edges:
            raise GraphIdentityError(f"edges declare the triple {triple} more than once")
        seen_edges.add(triple)
        copy = dict(edge)
        copy["sourceRefs"] = ordered_set(edge["sourceRefs"], f"edge {triple} sourceRefs")
        edges.append(copy)
    content["edges"] = sorted(edges, key=lambda e: (e["from"], e["type"], e["to"]))

    content["retiredIds"] = ordered_set(graph["retiredIds"], "retiredIds")

    for field in ("openQuestions", "assumptions"):
        items = []
        for item in ordered_by_id(graph[field], field):
            copy = dict(item)
            copy["affectedIds"] = ordered_set(
                item["affectedIds"], f"{field} {item['id']} affectedIds"
            )
            items.append(copy)
        content[field] = items

    return content


def pre_image(graph: dict) -> str:
    return json.dumps(
        pre_image_object(graph), sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )


def main() -> int:
    graph = json.loads(sys.stdin.read())
    text = pre_image(graph).encode("utf-8")
    sys.stdout.write(f"{len(text)} {hashlib.sha256(text).hexdigest()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
