import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 15_000,
    env: {
      DELPHI_API_ACCESS_KEY: "",
      DELPHI_API_KEY: "",
      ACCEPT_TERMS: "",
      DRY_RUN: "",
      LLM_PROVIDER: "",
      LLM_API_KEY: "",
    },
  }
});
