/**
 * Cooperative scheduling for the runner's pre-container preparation.
 *
 * Admission, private assembly, materialization and trusted verification are
 * built on synchronous Git and filesystem calls. Each individual call is short;
 * what made an embedding server unresponsive was running thousands of them
 * back to back without ever returning to the event loop, so no timer, no
 * incoming request and no AbortSignal callback could run.
 *
 * These helpers break that work into bounded batches and hand the loop back
 * between them. A single yield before a long scan would not help: the point is
 * to yield REPEATEDLY, throughout the work.
 */

/** Work items processed between yields. Small enough to keep latency low. */
export const DEFAULT_BATCH_SIZE = 64;

/** Raised when preparation is cancelled. Never mapped onto a check result. */
export class PreparationCancelledError extends Error {
  public readonly code: string;
  constructor(stage: string) {
    super(`preparation cancelled during ${stage}`);
    this.name = 'PreparationCancelledError';
    this.code = 'cancelled';
  }
}

/**
 * Return control to the event loop.
 *
 * `setImmediate` runs after I/O callbacks and timers already due, so a timer
 * scheduled by the caller and an abort delivered by another task both get to
 * run before preparation resumes. A resolved promise would NOT do this: it is a
 * microtask and drains without ever leaving the current macrotask.
 */
export const yieldToEventLoop = (): Promise<void> =>
  new Promise((resolve) => { setImmediate(resolve); });

/** Whether cancellation has been requested, read through a call so an earlier
 * narrowing cannot convince the compiler a later read is impossible. */
export const isAborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

/** Throw if cancelled. Called at every batch boundary. */
export function throwIfAborted(signal: AbortSignal | undefined, stage: string): void {
  if (isAborted(signal)) throw new PreparationCancelledError(stage);
}

/**
 * Run `step` over every item, yielding to the event loop and checking for
 * cancellation every `batchSize` items.
 *
 * Cancellation is checked BEFORE the first item too, so an already-aborted
 * signal does no work at all.
 */
export async function forEachCooperatively<T>(
  items: readonly T[],
  stage: string,
  step: (item: T, index: number) => void,
  options: { readonly signal?: AbortSignal; readonly batchSize?: number } = {},
): Promise<void> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  throwIfAborted(options.signal, stage);
  for (let i = 0; i < items.length; i += 1) {
    step(items[i] as T, i);
    if ((i + 1) % batchSize === 0) {
      await yieldToEventLoop();
      throwIfAborted(options.signal, stage);
    }
  }
  // A final yield, so even work shorter than one batch does not run the next
  // stage inside the same macrotask as this one.
  await yieldToEventLoop();
  throwIfAborted(options.signal, stage);
}

/** Yield between coarse stages, so a short stage still returns the loop. */
export async function stageBoundary(signal: AbortSignal | undefined, stage: string): Promise<void> {
  await yieldToEventLoop();
  throwIfAborted(signal, stage);
}
