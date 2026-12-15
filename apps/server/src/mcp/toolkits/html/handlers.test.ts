import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as Stream from "effect/Stream";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import { layerPreview } from "./handlers.ts";
import { HtmlPreviewToolkit } from "./tools.ts";

const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
const SCREENSHOT_PATH = "/t3-test-attachments/thread-1-preview.png";

const previewInputs: Array<{ readonly persistScreenshot?: boolean | undefined }> = [];

const stubHtmlRender = HtmlRender.HtmlRender.of({
  prepare: (html) => Effect.succeed(html),
  publish: () => Effect.die("unused"),
  preview: (input) => {
    previewInputs.push({ persistScreenshot: input.persistScreenshot });
    return Effect.succeed({
      png: PNG_BASE64,
      ...(input.persistScreenshot === true ? { screenshotPath: SCREENSHOT_PATH } : {}),
      width: 390,
      contentHeight: 120,
      capturedHeight: 120,
      consoleMessages: [],
    });
  },
});

const withHtmlScope = flow(
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration"] as const),
    issuedAt: 1,
  }),
  Effect.provideService(HtmlRender.HtmlRender, stubHtmlRender),
  Effect.provide(liveThreadsLayer),
);

const preview = (input: { readonly html: string; readonly screenshot?: boolean }) =>
  Effect.gen(function* () {
    const toolkit = yield* HtmlPreviewToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerPreview)),
    );
    const results = yield* toolkit
      .handle("html_preview", input)
      .pipe(Stream.unwrap, Stream.runCollect);
    return results.at(-1)?.result;
  });

describe("html_preview screenshot cap", () => {
  it.effect("returns the saved PNG path without inline bytes by default", () =>
    Effect.gen(function* () {
      previewInputs.length = 0;
      const result = yield* preview({ html: "<p>Revenue</p>" });
      expect(result).toEqual({
        width: 390,
        contentHeight: 120,
        capturedHeight: 120,
        consoleMessages: [],
        screenshotPath: SCREENSHOT_PATH,
      });
      expect(JSON.stringify(result)).not.toContain(PNG_BASE64);
      expect(previewInputs).toEqual([{ persistScreenshot: true }]);
    }).pipe(withHtmlScope),
  );

  it.effect("attaches the inline PNG only when screenshot:true", () =>
    Effect.gen(function* () {
      previewInputs.length = 0;
      const result = yield* preview({ html: "<p>Revenue</p>", screenshot: true });
      expect(result).toEqual({
        width: 390,
        contentHeight: 120,
        capturedHeight: 120,
        consoleMessages: [],
        screenshot: {
          mimeType: "image/png",
          data: PNG_BASE64,
          width: 390,
          height: 120,
        },
      });
      expect(previewInputs).toEqual([{ persistScreenshot: false }]);
    }).pipe(withHtmlScope),
  );
});
