import { parentPort } from "node:worker_threads";
import { transliterate } from "transliterate-any-to-any";
import type { WorkerRequest, WorkerResponse } from "./transliteration-pool";

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const port = parentPort;
if (!port) throw new Error("transliteration-worker must run as a worker thread");

port.on("message", async ({ id, texts, options }: WorkerRequest) => {
  let response: WorkerResponse;
  try {
    response = { id, ok: true, results: await transliterate(texts, options) };
  } catch (error) {
    response = { id, ok: false, message: describeError(error) };
  }
  try {
    port.postMessage(response);
  } catch (error) {
    port.postMessage({ id, ok: false, message: describeError(error) });
  }
});
