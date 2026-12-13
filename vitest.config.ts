import { configDefaults, defineConfig } from "vitest/config";

const integrationTests = "**/*.integration.test.ts";

export default defineConfig(({ mode }) => ({
  test:
    mode === "integration"
      ? { include: [integrationTests], testTimeout: 30_000 }
      : { exclude: [...configDefaults.exclude, integrationTests] },
}));
