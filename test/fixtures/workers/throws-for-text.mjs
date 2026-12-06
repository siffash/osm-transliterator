import { parentPort } from "node:worker_threads";
import { transliterate } from "transliterate-any-to-any";

const FAILING_TEXT = "Brokenville";

parentPort.on("message", async ({ id, texts, options }) => {
  try {
    if (texts.includes(FAILING_TEXT)) throw new Error(`injected failure for ${FAILING_TEXT}`);
    parentPort.postMessage({ id, ok: true, results: await transliterate(texts, options) });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, message: error.message });
  }
});
