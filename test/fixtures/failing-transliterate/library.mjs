import * as real from "transliterate-any-to-any";

export * from "transliterate-any-to-any";

export const transliterate = async (text, options) => {
  const texts = Array.isArray(text) ? text : [text];
  if (options.to === "ru" && texts.includes("Lakeview")) {
    throw new Error("injected failure for Lakeview");
  }
  return real.transliterate(text, options);
};
