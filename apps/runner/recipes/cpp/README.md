# C and C++, GoogleTest

`project/` is the sample the recipe is tried on. To use it, put `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` (as `run-check.mjs`) into a trusted folder of their own, then:

```sh
docker build -t shop-check .
node apps/server/dist/checks-entry-cli.js --project <id> --repository <dir> --work <dir> \
  --trusted <that folder> --accept <acceptance id> \
  --image "shop-check@$(docker image inspect --format '{{.Id}}' shop-check)"
```

The sample passes within the limits it prints; raise them in the entry as your project grows (docs/CONFIGURATION.md).

- **Change:** `candidate` (`src`, `include`), `api/` headers, `minPassed`. For C use `gcc` and `*.c`.
- **Where your tests lie:** `protected/tests/`, and the interface the tests are written against in `protected/api/`. The tests are compiled seeing only `api/`; `include/` of the participants is given to `src/` alone. Only files directly in `src/` are compiled.
- **Dependencies:** `apk add` in the Dockerfile. A test that a source file registers runs in the same program and is counted; every test of yours still runs.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
