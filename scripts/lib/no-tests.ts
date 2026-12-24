// Every Vite config imports this, so Vitest (and the Playwright browsers it starts) refuses to run.
if (process.env.VITEST) {
  throw new Error(
    "Vitest, Playwright and smoke suites are banned in this repo. Run `vp run check:changed`. " +
      "Guard behaviour with a type, a lint rule, an explicit runtime error or a small `node --test` file.",
  );
}
