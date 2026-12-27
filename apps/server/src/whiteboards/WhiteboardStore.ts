// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- small files, read and written whole.
// The whiteboards: one JSON file each in <T3 home>/customize-whiteboards, in the shape they have
// always had, so agents on this machine can read and draw on them as files too.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Whiteboard, WhiteboardSave, WhiteboardSummary } from "@t3tools/shared/pageSections";

const ID = /^[a-z0-9_-]{1,64}$/;
export const isBoardId = (id: string) => ID.test(id);
const KIND = "excalidraw-v1";

interface BoardFile {
  readonly title?: string;
  readonly updatedAt?: string;
  readonly tldrawSnapshot?: {
    readonly kind?: string;
    readonly elements?: Whiteboard["elements"];
    readonly appState?: unknown;
  };
}

const drawn = (elements: Whiteboard["elements"]) =>
  elements.filter((element) => element["isDeleted"] !== true);

export class WhiteboardStore {
  readonly #folder: string;

  constructor(baseDir: string) {
    this.#folder = NodePath.join(baseDir, "customize-whiteboards");
  }

  #file(id: string): string {
    return NodePath.join(this.#folder, `${id}.json`);
  }

  list(): ReadonlyArray<WhiteboardSummary> {
    if (!NodeFS.existsSync(this.#folder)) return [];
    return NodeFS.readdirSync(this.#folder)
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => this.read(name.slice(0, -5)) ?? [])
      .map(({ id, title, updatedAt, elements }) => ({
        id,
        title,
        updatedAt,
        shapes: drawn(elements).length,
      }))
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  read(id: string): Whiteboard | null {
    if (!isBoardId(id) || !NodeFS.existsSync(this.#file(id))) return null;
    const text = NodeFS.readFileSync(this.#file(id), "utf8");
    const board = JSON.parse(text) as BoardFile;
    return {
      id,
      title: board.title ?? id,
      updatedAt: board.updatedAt ?? "",
      elements: board.tldrawSnapshot?.elements ?? [],
      revision: NodeCrypto.createHash("sha256").update(text).digest("base64url").slice(0, 16),
    };
  }

  /** The saved board, or null when somebody saved a newer copy than the one this edit started from. */
  save(id: string, { title, elements, revision }: WhiteboardSave): Whiteboard | null {
    if (!isBoardId(id)) throw new Error("A board's name is letters, digits, - and _.");
    const now = new Date().toISOString();
    const before = this.read(id);
    if ((before?.revision ?? null) !== revision) return null;
    const file = this.#file(id);
    NodeFS.mkdirSync(NodePath.join(this.#folder, "history"), { recursive: true });
    if (before) {
      // How the board was when the day's first edit came.
      const kept = NodePath.join(this.#folder, "history", `${id}-${now.slice(0, 10)}.json`);
      if (!NodeFS.existsSync(kept)) NodeFS.copyFileSync(file, kept);
    }
    const old = before ? (JSON.parse(NodeFS.readFileSync(file, "utf8")) as BoardFile) : {};
    const live = drawn(elements);
    const next = {
      ...old,
      id,
      title,
      updatedAt: now,
      tldrawSnapshot: { ...old.tldrawSnapshot, kind: KIND, elements },
      shapeCount: live.length,
      textSummary: live.flatMap((e) => (typeof e["text"] === "string" ? [e["text"]] : [])),
    };
    NodeFS.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2));
    NodeFS.renameSync(`${file}.tmp`, file);
    return this.read(id);
  }
}
