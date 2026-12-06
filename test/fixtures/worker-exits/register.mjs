import { registerHooks } from "node:module";

const library = new URL("./library.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "transliterate-any-to-any" && context.parentURL !== library) {
      return { url: library, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
