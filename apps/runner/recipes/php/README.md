# PHP, PHPUnit

`project/` is the sample the recipe is tried on. To use it, put `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` (as `run-check.mjs`) into a trusted folder of their own, then:

```sh
docker build -t shop-check .
node apps/server/dist/checks-entry-cli.js --project <id> --repository <dir> --work <dir> \
  --trusted <that folder> --accept <acceptance id> \
  --image "shop-check@$(docker image inspect --format '{{.Id}}' shop-check)"
```

The sample passes within the limits it prints; raise them in the entry as your project grows (docs/CONFIGURATION.md).

- **Change:** `candidate` (`src`), `minPassed`, the folder of tests.
- **Where your tests lie:** `protected/tests/`. `--no-configuration` leaves every `phpunit.xml` unread; add your own with `--configuration` and put it in `protected/`.
- **Dependencies:** The PHPUnit phar, pinned by checksum. Install Composer packages in the image and require their autoloader from a protected bootstrap; never a `vendor/` or autoloader from the saved work.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
