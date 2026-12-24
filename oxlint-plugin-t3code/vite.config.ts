import { defineConfig } from "vite-plus";

// This project cannot import scripts/lib/no-tests.ts (outside its tsconfig), so the guard is inline.
if (process.env.VITEST)
  throw new Error("Vitest, Playwright and smoke suites are banned in this repo.");

export default defineConfig({});
