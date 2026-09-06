#!/usr/bin/env python3
"""Bounded, local Git primitive proof. Does not run a model or the product."""
from pathlib import Path
import hashlib
import json
import os
import subprocess
import tempfile
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[1]

def main():
    scratch = Path(tempfile.mkdtemp(prefix="cocurrent-git-proof-"))
    repo = scratch / "synthetic"
    repo.mkdir()
    env = dict(os.environ)
    env.update({
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_AUTHOR_NAME": "Synthetic Fixture",
        "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
        "GIT_COMMITTER_NAME": "Synthetic Fixture",
        "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
    })
    def git(*args, data=None, custom=None, allowed=(0,)):
        result = subprocess.run(
            ["git", *args], cwd=repo, env=custom or env,
            input=data, text=True, capture_output=True, timeout=20
        )
        if result.returncode not in allowed:
            raise AssertionError(f"git {args[0]} failed: {result.returncode}: {result.stderr[:500]}")
        return result

    git("init", "-q", "-b", "main")
    (repo / "producer.txt").write_text("value=base\n")
    (repo / "consumer.txt").write_text("reads=base\n")
    git("add", "producer.txt", "consumer.txt")
    git("commit", "-q", "-m", "Synthetic baseline")
    base = git("rev-parse", "HEAD").stdout.strip()
    before = {
        "head": base,
        "refs": git("show-ref").stdout,
        "index": hashlib.sha256((repo / ".git/index").read_bytes()).hexdigest(),
        "files": {p.name: p.read_bytes().hex() for p in repo.glob("*.txt")},
    }

    def synthetic(label, changes):
        local_env = dict(env)
        local_env["GIT_INDEX_FILE"] = str(scratch / (label + ".index"))
        git("read-tree", base, custom=local_env)
        for name, content in sorted(changes.items()):
            blob = git("hash-object", "-w", "--stdin", data=content).stdout.strip()
            git("update-index", "--add", "--cacheinfo", "100644", blob, name, custom=local_env)
        tree = git("write-tree", custom=local_env).stdout.strip()
        commit = git("commit-tree", tree, "-p", base, data="Synthetic " + label + "\n").stdout.strip()
        return commit

    left = synthetic("left", {"producer.txt": "value=left\n"})
    right = synthetic("right", {"consumer.txt": "reads=right\n"})
    clean = git("merge-tree", "--write-tree", left, right).stdout.splitlines()[0]
    assert git("show", clean + ":producer.txt").stdout == "value=left\n"
    assert git("show", clean + ":consumer.txt").stdout == "reads=right\n"
    conflict_side = synthetic("conflict", {"producer.txt": "value=other\n"})
    conflict = git("merge-tree", "--write-tree", left, conflict_side, allowed=(1,))
    assert conflict.returncode == 1
    assert "CONFLICT" in conflict.stdout
    after = {
        "head": git("rev-parse", "HEAD").stdout.strip(),
        "refs": git("show-ref").stdout,
        "index": hashlib.sha256((repo / ".git/index").read_bytes()).hexdigest(),
        "files": {p.name: p.read_bytes().hex() for p in repo.glob("*.txt")},
    }
    assert before == after
    result = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "classification": "LOCAL_PRIMITIVE_PROOF_ONLY",
        "gitVersion": git("--version").stdout.strip(),
        "assertions": {
            "disjointSyntheticMerge": True,
            "bothContentsPreserved": True,
            "sameLineConflictDetected": True,
            "participantHeadUnchanged": True,
            "participantRefsUnchanged": True,
            "participantIndexBytesUnchanged": True,
            "participantWorkingFilesUnchanged": True,
        },
        "notProven": ["native hooks", "distributed snapshot capture", "container isolation", "product execution"],
        "scratchRetained": str(scratch),
    }
    output = ROOT / "evidence/git-probe.json"
    output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps({"passed": 7, "evidence": str(output), "scope": result["classification"]}))

if __name__ == "__main__":
    main()
