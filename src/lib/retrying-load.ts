/** A lazy import that may fail on weak WiFi: one try at a time, a short pause after a failure. */
export function retryingLoad(load: () => Promise<void>, pauseMs = 1500, clock: () => number = Date.now) {
  let running: Promise<void> | null = null;
  let done = false;
  let failedAt = -Infinity;
  return (): Promise<void> => {
    if (done) return Promise.resolve();
    if (!running && clock() - failedAt < pauseMs) return Promise.resolve();
    running ??= load().then(
      () => {
        done = true;
      },
      () => {
        failedAt = clock();
        running = null;
      },
    );
    return running;
  };
}
