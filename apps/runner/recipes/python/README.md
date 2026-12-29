# Python, pytest

Copy this folder. The trusted folder is `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` as `run-check.mjs`; `project/` is the sample the recipe is tried on.

- **Change:** `candidate` (`src`), `minPassed`, the `pip install` line of the Dockerfile.
- **Where your tests lie:** `protected/`: `pytest.ini`, `conftest.py` and `tests/`. pytest looks for tests only under `tests`, so a saved `conftest.py` or test elsewhere is never loaded.
- **Dependencies:** Wheels installed by the Dockerfile; pin them with hashes (`pip install --require-hashes -r requirements.txt`). `conftest.py` appends `src` to the import path, so a saved file never takes the place of a library.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
