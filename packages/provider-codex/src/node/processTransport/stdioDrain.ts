import type { Readable } from 'node:stream';

/** A descendant can hold Codex's pipe open after exit. Only time when the
 * provider is actively reading counts toward the drain deadline. */
const EXIT_STDIO_DRAIN_MS = 250;

export function watchCodexStdioDrain(stdout: Readable, stderr: Readable) {
  const drained = Promise.withResolvers<void>();
  let ended = 0;
  let exiting = false;
  let backpressured = false;
  let timer: NodeJS.Timeout | undefined;

  function stop(): void {
    clearTimeout(timer);
    timer = undefined;
    drained.resolve();
  }

  function schedule(): void {
    clearTimeout(timer);
    timer = exiting && !backpressured ? setTimeout(stop, EXIT_STDIO_DRAIN_MS) : undefined;
  }

  function watch(stream: Readable): void {
    const end = () => {
      stream.off('end', end).off('close', end);
      ended++;
      if (ended === 2 && !backpressured) stop();
    };
    stream.once('end', end).once('close', end);
  }
  watch(stdout);
  watch(stderr);

  return {
    afterExit() {
      exiting = true;
      if (ended === 2 && !backpressured) stop();
      else schedule();
      return drained.promise;
    },
    setBackpressured(full: boolean) {
      backpressured = full;
      if (ended === 2 && !full) stop();
      else schedule();
    },
    stop,
  };
}
