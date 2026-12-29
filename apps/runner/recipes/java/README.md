# Java, JUnit console

Copy this folder. The trusted folder is `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` as `run-check.mjs`; `project/` is the sample the recipe is tried on.

- **Change:** `candidate` (`src`), `minPassed`, jars in the Dockerfile and on the two class paths.
- **Where your tests lie:** `protected/test/` and `protected/build.mjs`. Only the classes compiled from `test/` are searched for tests.
- **Dependencies:** Jars added by the Dockerfile, pinned by checksum. Keep the build in `build.mjs`: a shell `$(find ...)` splits a saved name into options.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
