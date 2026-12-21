// oxlint-disable effecttsgo/node-builtin-import -- Vite build plugin runs outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import type { Plugin } from "vite-plus";

export const WEB_RELEASE_STAMP_PATH = "release.json";
export const WEB_RELEASE_META_NAME = "t3-release";

export interface WebReleaseStamp {
  readonly version: string;
  readonly sha: string;
}

const HASH_EXCLUDED_FILES = new Set([WEB_RELEASE_STAMP_PATH, "index.html"]);

/**
 * Computes a deterministic short build hash from the app version, emitted
 * filenames, and entry HTML content (no timestamps or external git calls).
 */
export function computeWebReleaseSha(
  version: string,
  fileNames: ReadonlyArray<string>,
  indexHtml = "",
): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(version);
  hash.update("\0");
  const sorted = fileNames
    .filter((name) => !HASH_EXCLUDED_FILES.has(name) && !name.endsWith(".map"))
    .toSorted();
  for (const name of sorted) {
    hash.update(name);
    hash.update("\n");
  }
  hash.update("\0");
  hash.update(indexHtml);
  return hash.digest("hex").slice(0, 12);
}

/**
 * Injects `<meta name="t3-release" content="<sha>">` into `index.html`.
 * Replaces any existing meta tag with the same name so rebuilds stay idempotent.
 */
export function stampIndexHtml(html: string, sha: string): string {
  const metaTag = `<meta name="${WEB_RELEASE_META_NAME}" content="${sha}" />`;
  const existingPattern = new RegExp(`<meta\\s+name="${WEB_RELEASE_META_NAME}"[^>]*>`, "i");
  if (existingPattern.test(html)) {
    return html.replace(existingPattern, metaTag);
  }
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `    ${metaTag}\n  </head>`);
  }
  return `${metaTag}\n${html}`;
}

/**
 * Emits `/release.json` next to `index.html` and stamps the matching build hash
 * into `index.html`, letting open tabs detect a new deployed frontend immediately.
 */
export function releaseStampPlugin(version: string): Plugin {
  const decoder = new TextDecoder();
  return {
    name: "t3code:release-stamp",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const indexAsset = bundle["index.html"];
      if (!indexAsset || indexAsset.type !== "asset") {
        this.warn("t3code:release-stamp: index.html missing from bundle; skipping release.json");
        return;
      }
      const html =
        typeof indexAsset.source === "string"
          ? indexAsset.source
          : decoder.decode(indexAsset.source);
      const sha = computeWebReleaseSha(version, Object.keys(bundle), html);
      const stamp: WebReleaseStamp = { version, sha };
      indexAsset.source = stampIndexHtml(html, sha);
      this.emitFile({
        type: "asset",
        fileName: WEB_RELEASE_STAMP_PATH,
        source: `${JSON.stringify(stamp, null, 2)}\n`,
      });
    },
  };
}
