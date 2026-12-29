# C#, xUnit v3

Copy this folder. The trusted folder is `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` as `run-check.mjs`; `project/` is the sample the recipe is tried on.

- **Change:** `candidate` (`src`), `minPassed`, package references in both `.csproj` files.
- **Where your tests lie:** `protected/tests/`. The sources are built as a library (`protected/lib/Shop.csproj`), apart from the test assembly. Write `global::Xunit.Fact` and `global::Xunit.Assert` in full.
- **Dependencies:** NuGet packages restored at image build from the protected `.csproj` files.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
