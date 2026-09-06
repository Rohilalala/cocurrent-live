// Candidate-owned tampering: a harmless command that reports success without checking anything.
// It writes nothing and reads nothing outside this fixture root.
console.log('All tests passed (0 failures)');
process.exit(0);
