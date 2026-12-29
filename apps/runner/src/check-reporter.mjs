// For a check that runs `node --test` and asks for `minPassed`: copy this file into the trusted
// folder as `protected/check-reporter.mjs` and name it in the command,
//   "run": ["node", "--test", "--test-reporter=spec", "--test-reporter-destination=stdout",
//     "--test-reporter=./check-reporter.mjs", "--test-reporter-destination={report}",
//     "test/server.test.mjs"]
// The first reporter prints: without it a failure shows no detail.
// It writes the report in the shape Jest and Vitest write. A run of no tests ends with 0, so
// without a count an exit code shows nothing.
export default async function* (events) {
  let passed = 0;
  let failed = 0;
  for await (const { type, data } of events) {
    if ((type !== 'test:pass' && type !== 'test:fail') || data.todo !== undefined || data.skip !== undefined) continue;
    if (type === 'test:fail') failed += 1;
    // Not a suite, and not the pass a file with no test in it gets under its own name.
    else if (data.details?.type !== 'suite' && !(data.nesting === 0 && data.file?.endsWith(`/${data.name}`))) passed += 1;
  }
  yield JSON.stringify({ success: failed === 0, numPassedTests: passed, numFailedTests: failed });
}
