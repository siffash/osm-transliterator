import { describe, expect, it } from "vitest";
import { lookAhead } from "./look-ahead";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const numbers = (count: number, read: number[] = []) =>
  (async function* () {
    for (let index = 1; index <= count; index++) {
      read.push(index);
      yield index;
    }
  })();

describe("lookAhead", () => {
  it("rejects a window that is not a positive integer", async () => {
    for (const window of [0, -1, 1.5, Number.NaN]) {
      const ahead = lookAhead(numbers(1), window, async item => item);
      await expect(ahead.next()).rejects.toThrow(RangeError);
    }
  });

  it("hands out every item in the source's order, whatever order the work ends in", async () => {
    const results: number[] = [];
    for await (const { item, result } of lookAhead(numbers(10), 4, async value => {
      await delay((10 - value) * 2);
      return value * 10;
    })) {
      expect(await result).toBe(item * 10);
      results.push(item);
    }
    expect(results).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("keeps up to the window's number of items at work, and no more", async () => {
    let running = 0;
    let most = 0;
    const read: number[] = [];
    const ahead = lookAhead(numbers(20, read), 8, async () => {
      running++;
      most = Math.max(most, running);
      await delay(2);
      running--;
    });
    const first = await ahead.next();
    expect(read).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(running).toBe(8);
    if (!first.done) await first.value.result;
    for await (const { result } of ahead) await result;
    expect(most).toBe(8);
    expect(read).toHaveLength(20);
  });

  it("hands a failure over with its item, and goes on", async () => {
    const outcomes: string[] = [];
    for await (const { item, result } of lookAhead(numbers(3), 2, async value => {
      if (value === 2) throw new Error("two failed");
      return value;
    })) {
      outcomes.push(await result.then(String, (error: Error) => `${item}: ${error.message}`));
    }
    expect(outcomes).toEqual(["1", "2: two failed", "3"]);
  });

  it("aborts the work still running when it is left early, waits for it, and stops the source", async () => {
    const aborted: number[] = [];
    let settled = 0;
    let sourceClosed = false;
    const source = (async function* () {
      try {
        for (let index = 1; ; index++) yield index;
      } finally {
        sourceClosed = true;
      }
    })();
    for await (const { item } of lookAhead(
      source,
      3,
      (value, signal) =>
        new Promise<number>((resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted.push(value);
            setTimeout(() => {
              settled++;
              reject(signal.reason);
            }, 5);
          });
          if (value === 1) resolve(value);
        }),
    )) {
      expect(item).toBe(1);
      break;
    }
    expect(aborted).toEqual([1, 2, 3]);
    expect(settled).toBe(3);
    expect(sourceClosed).toBe(true);
  });

  it("passes the outer signal on, with its own reason", async () => {
    const stop = new AbortController();
    const reason = new Error("stop");
    const ahead = lookAhead(
      numbers(5),
      2,
      (_, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
      stop.signal,
    );
    const first = await ahead.next();
    stop.abort(reason);
    if (first.done) throw new Error("no first item");
    await expect(first.value.result).rejects.toBe(reason);
    await ahead.return(undefined);
  });

  it("starts no work once the outer signal is aborted, handing out the items with its reason", async () => {
    const stop = new AbortController();
    const reason = new Error("stop");
    stop.abort(reason);
    let started = 0;
    const outcomes: unknown[] = [];
    for await (const { result } of lookAhead(
      numbers(3),
      2,
      async () => {
        started++;
      },
      stop.signal,
    )) {
      outcomes.push(await result.catch((error: unknown) => error));
    }
    expect(started).toBe(0);
    expect(outcomes).toEqual([reason, reason, reason]);
  });

  it("fails with the source's error once the items before it are handed out", async () => {
    const source = (async function* () {
      yield 1;
      throw new Error("page query failed");
    })();
    const items: number[] = [];
    await expect(
      (async () => {
        for await (const { item } of lookAhead(source, 1, async value => value)) items.push(item);
      })(),
    ).rejects.toThrow("page query failed");
    expect(items).toEqual([1]);
  });
});
