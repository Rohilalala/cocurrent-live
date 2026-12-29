# Go, gotestsum

Copy this folder. The trusted folder is `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` as `run-check.mjs`; `project/` is the sample the recipe is tried on.

- **Change:** `candidate` (`cart`), the module name in `go.mod`, `minPassed`.
- **Where your tests lie:** `protected/test/`, a package of its own that imports the code. A saved `_test.go` beside the sources is not compiled into it. Never test `./...`.
- **Dependencies:** Modules downloaded at image build (see the Dockerfile) from the protected `go.mod` and `go.sum`; `GOPROXY=off`.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
