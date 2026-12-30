import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { isProviderQuotaExhausted } from "./providerErrorMessage.ts";

NodeTest.test("a spent quota is fatal; a short rate limit or cooldown keeps retrying", () => {
  NodeAssert.ok(
    isProviderQuotaExhausted(
      "All credentials for model m are cooling down (last error: usage_limit_reached: The usage limit has been reached)",
    ),
  );
  NodeAssert.ok(isProviderQuotaExhausted("Free usage limit reached"));
  NodeAssert.ok(isProviderQuotaExhausted("provider.free-limit"));
  NodeAssert.ok(!isProviderQuotaExhausted("Rate limited, retry in 2s"));
  NodeAssert.ok(!isProviderQuotaExhausted("All credentials for model m are cooling down"));
});
