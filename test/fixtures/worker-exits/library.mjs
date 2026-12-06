import { isMainThread } from "node:worker_threads";
import * as real from "transliterate-any-to-any";

export * from "transliterate-any-to-any";

export const transliterate = async (text, options) => {
  if (!isMainThread) process.exit(3);
  return real.transliterate(text, options);
};
