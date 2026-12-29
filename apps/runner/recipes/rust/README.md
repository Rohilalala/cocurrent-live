# Rust, cargo-nextest

Copy this folder. The trusted folder is `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` as `run-check.mjs`; `project/` is the sample the recipe is tried on.

- **Change:** `candidate` (`src`), `Cargo.toml` and `Cargo.lock`, the test name after `--test`, `minPassed`.
- **Where your tests lie:** `protected/tests/`. `--test` runs only that one, so unit tests in the sources are not counted; a saved `build.rs`, `tests/`, `benches/` or `.cargo/` outside `src` is not there.
- **Dependencies:** Crates fetched at image build (see the Dockerfile) from the protected `Cargo.lock`; `--locked`, offline.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
