let callbacks = new Set();
let frame = 0;
let dispatching = false;

function schedule() {
  if (!frame && !dispatching && callbacks.size) frame = requestAnimationFrame(run);
}

function run(time) {
  frame = 0;
  dispatching = true;
  try {
    for (const callback of [...callbacks]) {
      if (callbacks.has(callback)) callback(time);
    }
  } finally {
    dispatching = false;
    schedule();
  }
}

export function subscribeAnimationFrame(callback) {
  callbacks.add(callback);
  schedule();

  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    callbacks.delete(callback);
    if (!callbacks.size && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };
}
