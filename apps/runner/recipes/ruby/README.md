# Ruby, RSpec

Copy this folder. The trusted folder is `check.json`, `protected/` and `apps/runner/src/check-harness.mjs` as `run-check.mjs`; `project/` is the sample the recipe is tried on.

- **Change:** `candidate` (`lib`), `minPassed`, the `gem install` line, and in `run_specs.rb` any further gem the check itself loads.
- **Where your tests lie:** `protected/`: `run_specs.rb` and `spec/`. A saved file under `spec/` or an `.rspec` outside `lib` is never read.
- **Dependencies:** Gems installed by the Dockerfile. Run RSpec through `run_specs.rb`: started by `rspec` alone, `lib/` comes before every library.
- The tests run in the same process as the code they test (docs/SECURITY.md, "What holds in the starting harness's check").
