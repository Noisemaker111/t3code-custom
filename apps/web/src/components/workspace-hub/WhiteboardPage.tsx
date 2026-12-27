// Boards to draw on, kept on T3's server. Edits save by themselves; edits made meanwhile on another
// device or by an agent are merged shape by shape, never overwritten.
import "@excalidraw/excalidraw/index.css";

import {
  CaptureUpdateAction,
  Excalidraw,
  getSceneVersion,
  reconcileElements,
  restoreElements,
} from "@excalidraw/excalidraw";
import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { Whiteboard, WhiteboardSave, WhiteboardSummary } from "@t3tools/shared/pageSections";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "../../env";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useTheme } from "../../hooks/useTheme";
import { registerAfterReloadSnapshot } from "../../lib/reloadSnapshot";
import { companionFetch, companionRequest } from "../chat/ThreadCompanionApi";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

const SAVE_AFTER_MS = 650;
const LOOK_EVERY_MS = 10_000;
const LAST_BOARD = "t3code:whiteboard";
const UI = { tools: { image: false }, canvasActions: { saveToActiveFile: false } } as const;

type Elements = readonly OrderedExcalidrawElement[];
const elementsOf = (board: Whiteboard): Elements =>
  restoreElements(board.elements as unknown as Elements, null) as Elements;

/** What the server has after this save: the saved board, or the newer one that refused it. */
async function put(
  id: string,
  save: WhiteboardSave,
): Promise<{ saved: boolean; board: Whiteboard }> {
  const response = await companionRequest(`/api/whiteboards/${id}`, {
    init: { method: "PUT", body: JSON.stringify(save) },
  });
  if (!response.ok && response.status !== 409) throw new Error(`HTTP ${response.status}`);
  return { saved: response.ok, board: (await response.json()) as Whiteboard };
}

function Canvas({ board, onState }: { board: Whiteboard; onState: (state: string) => void }) {
  const { resolvedTheme } = useTheme();
  const [first] = useState(() => elementsOf(board));
  const api = useRef<ExcalidrawImperativeAPI | null>(null);
  const kept = useRef({ revision: board.revision, version: getSceneVersion(first) });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const saving = useRef(false);
  const again = useRef<() => void>(undefined);
  const saveIn = (ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => again.current?.(), ms);
  };

  /** Takes in the server's copy without losing what was drawn here since. */
  const merge = (newer: Whiteboard) => {
    if (!api.current || newer.revision === kept.current.revision) return;
    const remote = elementsOf(newer);
    const elements = reconcileElements(
      api.current.getSceneElementsIncludingDeleted(),
      remote as unknown as RemoteExcalidrawElement[],
      api.current.getAppState(),
    );
    kept.current = { revision: newer.revision, version: getSceneVersion(remote) };
    api.current.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER });
  };

  const save = useStableCallback(async () => {
    clearTimeout(timer.current);
    if (!api.current || saving.current) return;
    const elements = api.current.getSceneElementsIncludingDeleted();
    const version = getSceneVersion(elements);
    if (version === kept.current.version) return;
    saving.current = true;
    onState("Saving…");
    try {
      const { saved, board: answer } = await put(board.id, {
        title: board.title,
        elements: elements as unknown as Whiteboard["elements"],
        revision: kept.current.revision,
      });
      if (saved) {
        kept.current = { revision: answer.revision, version };
        onState("Saved");
      } else merge(answer);
    } catch {
      onState("Not saved: T3's server is not answering. Trying again.");
      saveIn(LOOK_EVERY_MS);
      return;
    } finally {
      saving.current = false;
    }
    // Drawn while it was saving, or merged with a newer copy.
    if (getSceneVersion(api.current.getSceneElementsIncludingDeleted()) !== kept.current.version)
      saveIn(SAVE_AFTER_MS);
  });

  const look = useStableCallback(async () => {
    if (document.visibilityState !== "visible" || saving.current) return;
    const newer = await companionFetch<Whiteboard>(`/api/whiteboards/${board.id}`).catch(
      () => null,
    );
    if (newer && !saving.current) merge(newer);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- looks for other devices' edits while open, and saves the last strokes on the way out
  useEffect(() => {
    again.current = () => void save();
    const every = setInterval(() => void look(), LOOK_EVERY_MS);
    const stop = registerAfterReloadSnapshot(() => void save());
    return () => {
      clearInterval(every);
      stop();
      void save();
    };
  }, [look, save]);

  return (
    <Excalidraw
      excalidrawAPI={(ready) => {
        api.current = ready;
      }}
      theme={resolvedTheme}
      initialData={{ elements: first, scrollToContent: true }}
      UIOptions={UI}
      onChange={(elements) => {
        if (getSceneVersion(elements) === kept.current.version) return;
        saveIn(SAVE_AFTER_MS);
      }}
    />
  );
}

export default function WhiteboardPage() {
  const [boards, setBoards] = useState<ReadonlyArray<WhiteboardSummary> | null>(null);
  const [board, setBoard] = useState<Whiteboard | null>(null);
  const [state, setState] = useState("");
  const [name, setName] = useState<string | null>(null);

  const open = useStableCallback(async (id: string) => {
    try {
      setBoard(await companionFetch<Whiteboard>(`/api/whiteboards/${id}`));
      setState("");
      localStorage.setItem(LAST_BOARD, id);
    } catch {
      setState("This board could not be opened.");
    }
  });

  const list = useStableCallback(async () => {
    try {
      const found = await companionFetch<{ boards: ReadonlyArray<WhiteboardSummary> }>(
        "/api/whiteboards",
      );
      setBoards(found.boards);
      return found.boards;
    } catch {
      setState("T3's server is not answering.");
      return [];
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the boards once when the page opens
  useEffect(() => {
    void list().then((found) => {
      const last = localStorage.getItem(LAST_BOARD);
      const start = found.find((b) => b.id === last) ?? found[0];
      if (start) void open(start.id);
    });
  }, [list, open]);

  const create = async () => {
    const title = name?.trim() ?? "";
    const id = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 64);
    if (!id) return setName(null);
    if (boards?.some((b) => b.id === id))
      return setState("There is already a board with that name.");
    try {
      await put(id, { title, elements: [], revision: null });
      setName(null);
      await list();
      await open(id);
    } catch {
      setState("The board could not be made.");
    }
  };

  return (
    <SidebarInset className="flex h-dvh min-h-0 flex-col overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="gap-2 border-b border-border">
        <div className="flex min-w-0 flex-1 items-center gap-2 [-webkit-app-region:no-drag]">
          <span className="text-sm font-semibold tracking-tight max-sm:sr-only">Whiteboard</span>
          {name === null ? (
            <>
              <select
                aria-label="Board"
                className="min-w-0 max-w-56 truncate rounded-md border border-border bg-card px-2 py-1 text-xs"
                value={board?.id ?? ""}
                onChange={(event) => void open(event.target.value)}
              >
                {boards?.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.title}
                  </option>
                ))}
              </select>
              <Button size="xs" variant="outline" onClick={() => setName("")}>
                New board
              </Button>
            </>
          ) : (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void create();
              }}
            >
              <Input
                size="sm"
                autoFocus
                aria-label="Board name"
                placeholder="Board name"
                className="w-36"
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setName(null);
                }}
              />
              <Button size="xs" type="submit">
                Create
              </Button>
            </form>
          )}
          <span role="status" className="ml-auto truncate text-2xs text-muted-foreground">
            {state}
          </span>
        </div>
      </WorkspacePageHeader>
      <div className="relative isolate min-h-0 flex-1">
        {board ? (
          <Canvas key={board.id} board={board} onState={setState} />
        ) : (
          <p className="p-6 text-sm text-muted-foreground">
            {boards?.length === 0 ? "No boards yet." : state ? "" : "Opening your boards…"}
          </p>
        )}
      </div>
    </SidebarInset>
  );
}
