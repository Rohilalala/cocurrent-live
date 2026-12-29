# C and C++, GoogleTest

Copy this folder. The trusted folder is `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` as `run-check.mjs`; `project/` is the sample the recipe is tried on.

- **Change:** `candidate` (`src`, `include`), `api/` headers, `minPassed`. For C use `gcc` and `*.c`.
- **Where your tests lie:** `protected/tests/`, and the interface the tests are written against in `protected/api/`. The tests are compiled seeing only `api/`; `include/` of the participants is given to `src/` alone. Only files directly in `src/` are compiled.
- **Dependencies:** `apk add` in the Dockerfile. A test that a source file registers runs in the same program and is counted; every test of yours still runs.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
