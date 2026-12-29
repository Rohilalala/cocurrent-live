# C#, xUnit v3

`project/` is the sample the recipe is tried on. To use it, put `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` (as `run-check.mjs`) into a trusted folder of their own, then:

```sh
docker build -t shop-check .
node apps/server/dist/checks-entry-cli.js --project <id> --repository <dir> --work <dir> \
  --trusted <that folder> --accept <acceptance id> \
  --image "shop-check@$(docker image inspect --format '{{.Id}}' shop-check)"
```

The sample passes within the limits it prints; raise them in the entry as your project grows (docs/CONFIGURATION.md).

- **Change:** `candidate` (`src`), `minPassed`, package references in both `.csproj` files.
- **Where your tests lie:** `protected/tests/`. The sources are built as a library (`protected/lib/Shop.csproj`), apart from the test assembly. Write `global::Xunit.Fact` and `global::Xunit.Assert` in full.
- **Dependencies:** NuGet packages restored at image build from the protected `.csproj` files.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
