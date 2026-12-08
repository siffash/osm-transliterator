export type Ahead<T, R> = { item: T; result: Promise<R> };

export async function* lookAhead<T, R>(
  source: AsyncIterable<T>,
  window: number,
  work: (item: T, signal: AbortSignal) => Promise<R>,
  signal?: AbortSignal,
): AsyncGenerator<Ahead<T, R>> {
  if (!Number.isInteger(window) || window < 1) {
    throw new RangeError(`window must be a positive integer, got ${window}`);
  }
  const abandon = new AbortController();
  const workSignal = signal ? AbortSignal.any([signal, abandon.signal]) : abandon.signal;
  const iterator = source[Symbol.asyncIterator]();
  const pending: Ahead<T, R>[] = [];
  let exhausted = false;
  try {
    for (;;) {
      while (!exhausted && pending.length < window) {
        const next = await iterator.next();
        if (next.done) {
          exhausted = true;
          break;
        }
        const item = next.value;
        const result = workSignal.aborted
          ? Promise.reject(workSignal.reason)
          : (async () => work(item, workSignal))();
        result.catch(() => undefined);
        pending.push({ item, result });
      }
      const first = pending[0];
      if (first === undefined) return;
      yield first;
      pending.shift();
    }
  } finally {
    abandon.abort(new Error("The look-ahead was left before its end"));
    await Promise.allSettled(pending.map(ahead => ahead.result));
    if (!exhausted) await iterator.return?.();
  }
}
