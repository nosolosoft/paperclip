import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    exclude: ["dist/**", "node_modules/**"],
    hookTimeout: 30_000,
    teardownTimeout: 30_000,
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});
