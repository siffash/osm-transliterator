import { parentPort } from "node:worker_threads";
import { transliterate } from "transliterate-any-to-any";

const EXIT_TEXT = "Crashtown";

parentPort.on("message", async ({ id, texts, options }) => {
  if (texts.includes(EXIT_TEXT)) process.exit(3);
  try {
    parentPort.postMessage({ id, ok: true, results: await transliterate(texts, options) });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, message: error.message });
  }
});
