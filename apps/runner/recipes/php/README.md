# PHP, PHPUnit

Copy this folder. The trusted folder is `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` as `run-check.mjs`; `project/` is the sample the recipe is tried on.

- **Change:** `candidate` (`src`), `minPassed`, the folder of tests.
- **Where your tests lie:** `protected/tests/`. `--no-configuration` leaves every `phpunit.xml` unread; add your own with `--configuration` and put it in `protected/`.
- **Dependencies:** The PHPUnit phar, pinned by checksum. Install Composer packages in the image and require their autoloader from a protected bootstrap; never a `vendor/` or autoloader from the saved work.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
