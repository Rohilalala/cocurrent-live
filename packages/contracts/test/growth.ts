/**
 * How much longer `run` takes on four times the input: about 4 for linear work, about 16 for
 * quadratic. Each side is the fastest of several samples taken in turn, and the small side is
 * batched to a few milliseconds, so a busy machine does not fail it (credential-content.test.ts).
 */
export function growth<T>(make: (n: number) => T, run: (input: T) => unknown, n: number): number {
  const small = make(n);
  const large = make(4 * n);
  const ms = (input: T, count: number): number => {
    const started = performance.now();
    for (let i = 0; i < count; i += 1) run(input);
    return (performance.now() - started) / count;
  };
  // Sized by doubling, not from one call: the first call is cold, 30 times slower than the rest
  // for a short scan, which made samples of 0.05 ms and a ratio of 12 for linear work (CI). The
  // faster of two, so a pause cannot end it early either. It also warms `run` up.
  let count = 1;
  while (Math.min(ms(small, count), ms(small, count)) * count < 2) count *= 2;
  let atN = Infinity;
  let at4N = Infinity;
  for (let r = 0; r < 7; r += 1) {
    atN = Math.min(atN, ms(small, count));
    at4N = Math.min(at4N, ms(large, Math.ceil(count / 4)));
  }
  return at4N / atN;
}
