import { describe, expect, it, vi } from "vite-plus/test";

import {
  computeWebReleaseSha,
  releaseStampPlugin,
  stampIndexHtml,
  WEB_RELEASE_META_NAME,
  WEB_RELEASE_STAMP_PATH,
} from "../../vite/releaseStamp";
import {
  applyWebUpdate,
  checkForWebUpdate,
  readRunningWebReleaseSha,
  watchForWebUpdate,
} from "./webUpdate";

describe("releaseStampPlugin", () => {
  it("produces deterministic hashes and stamps index.html identically to release.json", () => {
    const html = "<!doctype html><html><head><title>T3</title></head><body></body></html>";
    const files = ["index.html", "assets/index-abc12345.js", "assets/style-def67890.css"];
    const shaA = computeWebReleaseSha("0.1.16", files, html);
    const shaB = computeWebReleaseSha("0.1.16", [...files].toReversed(), html);
    expect(shaA).toBe(shaB);
    expect(shaA).toMatch(/^[a-f0-9]{12}$/);

    const emitted: Array<{ type: string; fileName: string; source: string }> = [];
    const indexAsset = { type: "asset" as const, source: html };
    const bundle = {
      "index.html": indexAsset,
      "assets/index-abc12345.js": { type: "chunk" as const, code: "console.log(1)" },
      "assets/style-def67890.css": { type: "asset" as const, source: "body{}" },
    };
    const plugin = releaseStampPlugin("0.1.16");
    const generateBundle = plugin.generateBundle as (
      this: { emitFile: (file: { type: string; fileName: string; source: string }) => void },
      options: unknown,
      bundle: Record<string, unknown>,
    ) => void;
    generateBundle.call(
      { emitFile: (file) => emitted.push(file) },
      {},
      bundle,
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.fileName).toBe(WEB_RELEASE_STAMP_PATH);
    const parsed = JSON.parse(emitted[0]!.source) as { version: string; sha: string };
    expect(parsed).toEqual({ version: "0.1.16", sha: shaA });
    expect(indexAsset.source).toContain(
      `<meta name="${WEB_RELEASE_META_NAME}" content="${shaA}" />`,
    );
    // Re-stamping replaces rather than duplicating the tag.
    const restamped = stampIndexHtml(indexAsset.source, "111111222222");
    expect(restamped.match(/t3-release/g)).toHaveLength(1);
    expect(restamped).toContain(`content="111111222222"`);
  });
});

describe("webUpdate", () => {
  it("reads the meta tag and returns null for missing or invalid values", () => {
    const mockDoc = (content: string | null) => ({
      querySelector: () => (content === null ? null : { getAttribute: () => content }) as Element | null,
    });
    expect(readRunningWebReleaseSha(mockDoc("abcdef123456"))).toBe("abcdef123456");
    expect(readRunningWebReleaseSha(mockDoc("not-a-sha"))).toBeNull();
    expect(readRunningWebReleaseSha(mockDoc(null))).toBeNull();
  });

  it("never reports up to date or offers an update when unknown", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await checkForWebUpdate({ runningSha: null, fetchImpl })).toEqual({ status: "unknown" });
    expect(fetchImpl).not.toHaveBeenCalled();

    fetchImpl.mockResolvedValueOnce(new Response("not found", { status: 404 }));
    expect(await checkForWebUpdate({ runningSha: "abcdef123456", fetchImpl })).toEqual({
      status: "unknown",
    });

    fetchImpl.mockResolvedValueOnce(new Response("not json", { status: 200 }));
    expect(await checkForWebUpdate({ runningSha: "abcdef123456", fetchImpl })).toEqual({
      status: "unknown",
    });
  });

  it("detects current vs available builds and bypasses cache", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ version: "0.1.16", sha: "abcdef123456" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ version: "0.1.17", sha: "fedcba654321" }), { status: 200 }),
      );

    expect(
      await checkForWebUpdate({ runningSha: "abcdef123456", fetchImpl, now: () => 42 }),
    ).toEqual({
      status: "current",
      live: { version: "0.1.16", sha: "abcdef123456" },
    });
    expect(fetchImpl).toHaveBeenCalledWith("/release.json?_=42", {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });

    expect(
      await checkForWebUpdate({ runningSha: "abcdef123456", fetchImpl, now: () => 99 }),
    ).toEqual({
      status: "available",
      live: { version: "0.1.17", sha: "fedcba654321" },
    });
  });

  it("watches focus/visibility, notifies once per sha, and cleans up listeners", async () => {
    const winTarget = new EventTarget();
    const docTarget = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });
    const onUpdateAvailable = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ version: "0.1.17", sha: "999999aaaaaa" }), { status: 200 }),
    );

    const watcher = watchForWebUpdate({
      runningSha: "abcdef123456",
      onUpdateAvailable,
      intervalMs: 0,
      fetchImpl,
      win: winTarget,
      doc: docTarget,
    });

    await watcher.start();
    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);
    expect(onUpdateAvailable).toHaveBeenCalledWith({
      version: "0.1.17",
      sha: "999999aaaaaa",
    });

    // Duplicate notifications for the same live SHA are suppressed.
    winTarget.dispatchEvent(new Event("focus"));
    await Promise.resolve();
    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);

    const callsBeforeStop = fetchImpl.mock.calls.length;
    watcher.stop();
    winTarget.dispatchEvent(new Event("focus"));
    docTarget.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    expect(fetchImpl.mock.calls.length).toBe(callsBeforeStop);

    const reload = vi.fn();
    applyWebUpdate(reload);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
