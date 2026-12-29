# Rust, cargo-nextest

`project/` is the sample the recipe is tried on. To use it, put `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` (as `run-check.mjs`) into a trusted folder of their own, then:

```sh
docker build -t shop-check .
node apps/server/dist/checks-entry-cli.js --project <id> --repository <dir> --work <dir> \
  --trusted <that folder> --accept <acceptance id> \
  --image "shop-check@$(docker image inspect --format '{{.Id}}' shop-check)"
```

The sample passes within the limits it prints; raise them in the entry as your project grows (docs/CONFIGURATION.md).

- **Change:** `candidate` (`src`), `Cargo.toml` and `Cargo.lock`, the test name after `--test`, `minPassed`.
- **Where your tests lie:** `protected/tests/`. `--test` runs only that one, so unit tests in the sources are not counted; a saved `build.rs`, `tests/`, `benches/` or `.cargo/` outside `src` is not there.
- **Dependencies:** Crates fetched at image build (see the Dockerfile) from the protected `Cargo.lock`; `--locked`, offline.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
