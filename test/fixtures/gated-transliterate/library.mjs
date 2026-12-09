import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as real from "transliterate-any-to-any";

export * from "transliterate-any-to-any";

const gateText = process.env.OSMT_GATE_TEXT;
const gateDir = process.env.OSMT_GATE_DIR;

const waitForRelease = async () => {
  writeFileSync(join(gateDir, "reached"), "");
  while (!existsSync(join(gateDir, "release"))) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

export const transliterate = async (text, options) => {
  const texts = Array.isArray(text) ? text : [text];
  if (gateText && gateDir && texts.includes(gateText)) await waitForRelease();
  return real.transliterate(text, options);
};
