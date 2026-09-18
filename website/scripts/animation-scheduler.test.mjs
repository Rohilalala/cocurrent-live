import assert from 'node:assert/strict';
import { test } from 'node:test';

async function schedulerHarness(name) {
  const queue = new Map();
  let nextId = 0;
  globalThis.requestAnimationFrame = (callback) => {
    const id = ++nextId;
    queue.set(id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => queue.delete(id);
  const { subscribeAnimationFrame } = await import(`../src/ui/animationScheduler.js?test=${name}`);
  return {
    subscribe: subscribeAnimationFrame,
    pending: () => queue.size,
    tick(time) {
      assert.equal(queue.size, 1, 'Exactly one native frame should be scheduled');
      const [id, callback] = queue.entries().next().value;
      queue.delete(id);
      callback(time);
    },
  };
}

test('visible effects share one frame and the final unsubscribe cancels it', async () => {
  const scheduler = await schedulerHarness('shared');
  const first = [];
  const second = [];
  const stopFirst = scheduler.subscribe((time) => first.push(time));
  const stopSecond = scheduler.subscribe((time) => second.push(time));
  assert.equal(scheduler.pending(), 1);
  scheduler.tick(16);
  assert.deepEqual(first, [16]);
  assert.deepEqual(second, [16]);
  stopFirst();
  scheduler.tick(32);
  assert.deepEqual(first, [16]);
  assert.deepEqual(second, [16, 32]);
  stopSecond();
  stopSecond();
  assert.equal(scheduler.pending(), 0);
});

test('subscribing during a frame cannot create a second animation loop', async () => {
  const scheduler = await schedulerHarness('subscribe-during-frame');
  let stopSecond;
  const stopFirst = scheduler.subscribe(() => {
    stopSecond ??= scheduler.subscribe(() => {});
  });
  scheduler.tick(16);
  assert.equal(scheduler.pending(), 1);
  scheduler.tick(32);
  stopFirst();
  stopSecond();
  assert.equal(scheduler.pending(), 0);
});

test('unsubscribing the last effect during its frame leaves no orphan frame', async () => {
  const scheduler = await schedulerHarness('unsubscribe-during-frame');
  const stop = scheduler.subscribe(() => stop());
  scheduler.tick(16);
  assert.equal(scheduler.pending(), 0);
});
