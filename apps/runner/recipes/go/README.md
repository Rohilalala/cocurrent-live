# Go, gotestsum

`project/` is the sample the recipe is tried on. To use it, put `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` (as `run-check.mjs`) into a trusted folder of their own, then:

```sh
docker build -t shop-check .
node apps/server/dist/checks-entry-cli.js --project <id> --repository <dir> --work <dir> \
  --trusted <that folder> --accept <acceptance id> \
  --image "shop-check@$(docker image inspect --format '{{.Id}}' shop-check)"
```

The sample passes within the limits it prints; raise them in the entry as your project grows (docs/CONFIGURATION.md).

- **Change:** `candidate` (`cart`), the module name in `go.mod`, `minPassed`.
- **Where your tests lie:** `protected/test/`, a package of its own that imports the code. A saved `_test.go` beside the sources is not compiled into it. Never test `./...`.
- **Dependencies:** Modules downloaded at image build (see the Dockerfile) from the protected `go.mod` and `go.sum`; `GOPROXY=off`.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
