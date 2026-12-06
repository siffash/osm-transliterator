import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
    "transliteration-worker": "src/adapter/transliteration-worker.ts",
  },
  format: ["esm"],
  dts: true,
  target: "es2022",
  platform: "node",
  shims: true,
  clean: true,
  minify: true,
});
