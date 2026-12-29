# Java, JUnit console

`project/` is the sample the recipe is tried on. To use it, put `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` (as `run-check.mjs`) into a trusted folder of their own, then:

```sh
docker build -t shop-check .
node apps/server/dist/checks-entry-cli.js --project <id> --repository <dir> --work <dir> \
  --trusted <that folder> --accept <acceptance id> \
  --image "shop-check@$(docker image inspect --format '{{.Id}}' shop-check)"
```

The sample passes within the limits it prints; raise them in the entry as your project grows (docs/CONFIGURATION.md).

- **Change:** `candidate` (`src`), `minPassed`, jars in the Dockerfile and on the two class paths.
- **Where your tests lie:** `protected/test/` and `protected/build.mjs`. Only the classes compiled from `test/` are searched for tests.
- **Dependencies:** Jars added by the Dockerfile, pinned by checksum. The check has no network, and `-Djdk.net.hosts.file` keeps the report writer from waiting 15 s for this machine's name. Keep the build in `build.mjs`: a shell `$(find ...)` splits a saved name into options.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
