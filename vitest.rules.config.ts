import { defineConfig } from "vitest/config";
import atLeast from "./packages/security/coverage.json" with { type: "json" };

/** `npm run test:rules`: the rules behind a verdict, with the least coverage the site promises at /docs/rules. */
export default defineConfig({
  test: {
    include: ["packages/security/src/**/*.test.ts"],
    coverage: {
      enabled: true,
      include: ["packages/security/src/**/*.ts"],
      exclude: ["**/*.test.ts", "**/cases.ts"],
      reporter: ["text"],
      reportsDirectory: "node_modules/.coverage",
      thresholds: atLeast,
    },
  },
});
