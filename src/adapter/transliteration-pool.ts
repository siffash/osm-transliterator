import { Worker } from "node:worker_threads";
import {
  type Transliterate,
  type TransliterateOptions,
  TransliteratorUnavailableError,
} from "../core/transliteration-engine";

export type WorkerRequest = { id: number; texts: string[]; options: TransliterateOptions };

export type WorkerResponse =
  { id: number; ok: true; results: unknown } | { id: number; ok: false; message: string };

export const WORKER_FILE = "transliteration-worker.mjs";

const WORKER_FAILED = "A transliteration worker failed";

export type TransliterationPoolOptions = { concurrency: number; workerPath?: string | URL };

export type TransliterationPool = {
  transliterate: Transliterate;
  close(): Promise<void>;
};

type Job = {
  request: WorkerRequest;
  resolve: (results: string[]) => void;
  reject: (error: Error) => void;
};

type Slot = { worker: Worker; job?: Job; failed: boolean };

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

class Pool implements TransliterationPool {
  private readonly slots: Slot[] = [];
  private queue: Job[] = [];
  private failure?: TransliteratorUnavailableError;
  private closed = false;
  private closing?: Promise<void>;
  private nextId = 0;

  constructor({ concurrency, workerPath = defaultWorkerPath() }: TransliterationPoolOptions) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError(`concurrency must be a positive integer, got ${concurrency}`);
    }
    try {
      for (let index = 0; index < concurrency; index++) this.slots.push(this.start(workerPath));
    } catch (error) {
      this.failure = new TransliteratorUnavailableError(
        `${WORKER_FAILED}: it could not be started: ${describeError(error)}`,
        { cause: error },
      );
    }
  }

  readonly transliterate: Transliterate = (texts, options) => {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(closedError());
    return new Promise<string[]>((resolve, reject) => {
      const request = { id: this.nextId++, texts: [...texts], options };
      this.queue.push({ request, resolve, reject });
      this.dispatch();
    });
  };

  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true;
      const error = closedError();
      for (const slot of this.slots) this.takeJob(slot)?.reject(error);
      this.rejectQueue(error);
      this.closing = Promise.all(this.slots.map(slot => slot.worker.terminate())).then(
        () => undefined,
      );
    }
    return this.closing;
  }

  private start(workerPath: string | URL): Slot {
    const slot: Slot = { worker: new Worker(workerPath), failed: false };
    slot.worker.on("message", (response: WorkerResponse) => this.receive(slot, response));
    slot.worker.on("error", error =>
      this.workerFailed(slot, `${WORKER_FAILED}: ${describeError(error)}`, error),
    );
    slot.worker.on("messageerror", error =>
      this.workerFailed(
        slot,
        `${WORKER_FAILED}: its reply could not be read: ${describeError(error)}`,
        error,
      ),
    );
    slot.worker.on("exit", code =>
      this.workerFailed(slot, `${WORKER_FAILED}: it exited with code ${code}`),
    );
    return slot;
  }

  private receive(slot: Slot, response: WorkerResponse): void {
    const job = slot.job;
    if (slot.failed || !job || job.request.id !== response.id) return;
    slot.job = undefined;
    if (response.ok) job.resolve(response.results as string[]);
    else job.reject(new Error(response.message));
    this.dispatch();
  }

  private workerFailed(slot: Slot, message: string, cause?: unknown): void {
    if (this.closed || slot.failed) return;
    slot.failed = true;
    const error = new TransliteratorUnavailableError(message, { cause });
    this.failure ??= error;
    this.takeJob(slot)?.reject(error);
    this.rejectQueue(this.failure);
    void slot.worker.terminate().catch(() => undefined);
  }

  private dispatch(): void {
    for (const slot of this.slots) {
      if (this.queue.length === 0) return;
      if (slot.failed || slot.job) continue;
      const job = this.queue.shift() as Job;
      slot.job = job;
      try {
        slot.worker.postMessage(job.request);
      } catch (error) {
        slot.job = undefined;
        job.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private takeJob(slot: Slot): Job | undefined {
    const job = slot.job;
    slot.job = undefined;
    return job;
  }

  private rejectQueue(error: Error): void {
    const queue = this.queue;
    this.queue = [];
    for (const job of queue) job.reject(error);
  }
}

const defaultWorkerPath = (): URL => new URL(`./${WORKER_FILE}`, import.meta.url);

const closedError = () =>
  new TransliteratorUnavailableError("The transliteration worker pool is closed");

export const createTransliterationPool = (
  options: TransliterationPoolOptions,
): TransliterationPool => new Pool(options);
