# Python, pytest

`project/` is the sample the recipe is tried on. To use it, put `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` (as `run-check.mjs`) into a trusted folder of their own, then:

```sh
docker build -t shop-check .
node apps/server/dist/checks-entry-cli.js --project <id> --repository <dir> --work <dir> \
  --trusted <that folder> --accept <acceptance id> \
  --image "shop-check@$(docker image inspect --format '{{.Id}}' shop-check)"
```

The sample passes within the limits it prints; raise them in the entry as your project grows (docs/CONFIGURATION.md).

- **Change:** `candidate` (`src`), `minPassed`, the `pip install` line of the Dockerfile.
- **Where your tests lie:** `protected/`: `pytest.ini`, `conftest.py` and `tests/`. pytest looks for tests only under `tests`, so a saved `conftest.py` or test elsewhere is never loaded.
- **Dependencies:** Wheels installed by the Dockerfile; pin them with hashes (`pip install --require-hashes -r requirements.txt`). `conftest.py` appends `src` to the import path, so a saved file never takes the place of a library.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
