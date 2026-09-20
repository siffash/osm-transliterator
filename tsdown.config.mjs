import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/cli.ts"],
  format: ["esm"],
  dts: true,
  target: "es2022",
  platform: "node",
  shims: true,
  clean: true,
  minify: true
});