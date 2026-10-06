/**
 * Hard time limits on plain timers.
 *
 * Every call that leaves the process (a page, a search) is wrapped in one of these, so it
 * always settles. Abort signals alone are not enough: `AbortSignal.timeout()` combined
 * through `AbortSignal.any()` has known Node issues where the timeout signal is garbage-
 * collected and never fires, and a stalled page once hung an answer for five minutes,
 * past its own 90 s cap. A setTimeout held in this closure cannot be collected early.
 */

/** Rejects with `message` if `work` has not settled within `ms`. */
export function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/**
 * An AbortSignal that fires when any of `parents` does: AbortSignal.any() with plain
 * listeners. The bench caught AbortSignal.any() dropping an abort, so a page the answer had
 * given up on kept loading and the answer waited for it anyway.
 */
export function linked(...parents: AbortSignal[]): AbortSignal {
  const ctl = new AbortController();
  for (const p of parents) {
    if (p.aborted) {
      ctl.abort(p.reason);
      break;
    }
    p.addEventListener('abort', () => ctl.abort(p.reason), { once: true });
  }
  return ctl.signal;
}

/**
 * An AbortSignal that fires when `parent` does or after `ms`, driven by a real timer.
 * Call `done()` once the work has settled, to clear the timer.
 */
export function deadline(parent: AbortSignal, ms: number, message: string): { signal: AbortSignal; done: () => void } {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error(message)), ms);
  const onParent = () => ctl.abort(parent.reason);
  if (parent.aborted) onParent();
  else parent.addEventListener('abort', onParent, { once: true });
  return {
    signal: ctl.signal,
    done: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParent);
    }
  };
}
