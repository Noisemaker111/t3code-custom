import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import {
  findDuplicateHtmlResponseKey,
  HTML_RENDER_MAX_REPLY_FIELDS,
  HTML_RENDER_MAX_REPLY_LIST_LENGTH,
  HTML_RENDER_MAX_REPLY_NAME_LENGTH,
  HTML_RENDER_MAX_REPLY_VALUE_LENGTH,
  htmlRenderReplyKey,
  htmlRenderReplyStateMessage,
  htmlRenderResponseText,
  injectHtmlRenderBootstrap,
  isValidHtmlRenderPromptId,
  readHtmlRenderReplyResponse,
  readHtmlRenderReplySubmitRequest,
} from "./htmlRender.ts";

NodeTest.describe("html render interactive replies", () => {
  NodeTest.it("validates prompt ids and rejects unsafe characters", () => {
    NodeAssert.equal(isValidHtmlRenderPromptId("deploy-target_1.v2:main"), true);
    NodeAssert.equal(isValidHtmlRenderPromptId(""), false);
    NodeAssert.equal(isValidHtmlRenderPromptId("bad prompt id"), false);
    NodeAssert.equal(isValidHtmlRenderPromptId("a".repeat(129)), false);
  });

  NodeTest.it("validates bounded form and 1-click reply payloads", () => {
    NodeAssert.deepEqual(
      readHtmlRenderReplyResponse({
        promptId: " target ",
        title: " Deploy target ",
        value: " staging ",
      }),
      {
        promptId: "target",
        title: "Deploy target",
        value: "staging",
      },
    );

    NodeAssert.deepEqual(
      readHtmlRenderReplyResponse({
        promptId: "review",
        fields: {
          env: "prod",
          checks: ["lint", "  ", "typecheck"],
        },
      }),
      {
        promptId: "review",
        fields: {
          env: "prod",
          checks: ["lint", "typecheck"],
        },
      },
    );

    // Must contain value or fields
    NodeAssert.equal(readHtmlRenderReplyResponse({ promptId: "empty" }), undefined);
    // Rejects prototype pollution keys
    NodeAssert.equal(
      readHtmlRenderReplyResponse({ promptId: "p", fields: { __proto__: "bad" } }),
      undefined,
    );
    NodeAssert.equal(
      readHtmlRenderReplyResponse({ promptId: "p", fields: { constructor: "bad" } }),
      undefined,
    );
    // Rejects oversized field count
    const tooManyFields = Object.fromEntries(
      Array.from({ length: HTML_RENDER_MAX_REPLY_FIELDS + 1 }, (_, i) => [`f${i}`, "v"]),
    );
    NodeAssert.equal(
      readHtmlRenderReplyResponse({ promptId: "p", fields: tooManyFields }),
      undefined,
    );
    // Rejects oversized field name
    NodeAssert.equal(
      readHtmlRenderReplyResponse({
        promptId: "p",
        fields: { ["k".repeat(HTML_RENDER_MAX_REPLY_NAME_LENGTH + 1)]: "v" },
      }),
      undefined,
    );
    // Rejects oversized value
    NodeAssert.equal(
      readHtmlRenderReplyResponse({
        promptId: "p",
        value: "x".repeat(HTML_RENDER_MAX_REPLY_VALUE_LENGTH + 1),
      }),
      undefined,
    );
    // Rejects oversized list
    NodeAssert.equal(
      readHtmlRenderReplyResponse({
        promptId: "p",
        fields: { items: Array.from({ length: HTML_RENDER_MAX_REPLY_LIST_LENGTH + 1 }, () => "x") },
      }),
      undefined,
    );
    // Rejects oversized total payload (> 8192 bytes)
    const bigFields = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`field_${i}`, "x".repeat(450)]),
    );
    NodeAssert.equal(
      readHtmlRenderReplyResponse({ promptId: "big", fields: bigFields }),
      undefined,
    );
  });

  NodeTest.it("parses JSON-RPC t3/reply/submit requests and builds t3/reply/state messages", () => {
    NodeAssert.deepEqual(
      readHtmlRenderReplySubmitRequest({
        jsonrpc: "2.0",
        id: 7,
        method: "t3/reply/submit",
        params: { promptId: "confirm", value: "Approve" },
      }),
      {
        id: 7,
        response: { promptId: "confirm", value: "Approve" },
      },
    );
    NodeAssert.equal(
      readHtmlRenderReplySubmitRequest({
        jsonrpc: "2.0",
        method: "t3/reply/submit",
        params: { promptId: "bad id", value: "Approve" },
      }),
      undefined,
    );
    NodeAssert.deepEqual(htmlRenderReplyStateMessage({ confirm: { status: "sent" } }), {
      jsonrpc: "2.0",
      method: "t3/reply/state",
      params: { states: { confirm: { status: "sent" } } },
    });
  });

  NodeTest.it("formats canonical human-readable user messages", () => {
    NodeAssert.equal(
      htmlRenderResponseText("Deploy", { promptId: "d", value: "production" }),
      "Deploy: production",
    );
    NodeAssert.equal(
      htmlRenderResponseText("Fallback", { promptId: "d", title: "Release", value: "ship" }),
      "Release: ship",
    );
    NodeAssert.equal(
      htmlRenderResponseText("Checklist", {
        promptId: "c",
        fields: { env: "staging", flags: ["a", "b"], note: "" },
      }),
      "Checklist:\n- env: staging\n- flags: a, b",
    );
    NodeAssert.equal(
      htmlRenderResponseText(undefined, {
        promptId: "c",
        value: "Approve",
        fields: { reason: "looks good" },
      }),
      "Approve\n- reason: looks good",
    );
  });

  NodeTest.it("dedupes replies by htmlResponse.key while allowing same-messageId replay", () => {
    const key = htmlRenderReplyKey("att-1", "deploy-target");
    const messages = [
      { id: "msg-1", role: "user", htmlResponse: { key } },
      { id: "msg-2", role: "assistant" },
    ];
    NodeAssert.equal(findDuplicateHtmlResponseKey(messages, key), true);
    NodeAssert.equal(findDuplicateHtmlResponseKey(messages, key, "msg-2"), true);
    NodeAssert.equal(findDuplicateHtmlResponseKey(messages, key, "msg-1"), false);
    NodeAssert.equal(
      findDuplicateHtmlResponseKey(messages, htmlRenderReplyKey("att-1", "other")),
      false,
    );
  });

  NodeTest.it("injects reply bridge listeners into bootstrapped HTML documents", () => {
    const html = injectHtmlRenderBootstrap(
      '<!doctype html><html><head></head><body><form data-t3-reply="p1"></form></body></html>',
    );
    NodeAssert.match(html, /t3\/reply\/submit/);
    NodeAssert.match(html, /t3\/reply\/state/);
    NodeAssert.match(html, /data-t3-reply-state/);
  });
});
