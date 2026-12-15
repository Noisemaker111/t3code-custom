import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Tldraw,
  createShapeId,
  getSnapshot,
  loadSnapshot,
  renderPlaintextFromRichText,
  toRichText,
  type Editor,
  type TLEditorSnapshot,
  type TLRichText,
  type TLShape,
  type TLStoreSnapshot,
} from "tldraw";
import "tldraw/tldraw.css";
import { isElectron } from "../../env";
import { useProjects } from "../../state/entities";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  fmtCompact,
  hubGet,
  hubPeek,
  hubPut,
  hubSeedCache,
  type ProjectSourceAudit,
  type ProjectsAuditResponse,
  type WhiteboardDoc,
} from "./hubApi";

interface BoardSummaryItem {
  id: string;
  title: string;
  updatedAt?: string;
}

interface HubProjectItem {
  id: string;
  title: string;
  workspaceRoot?: string;
  cwd?: string;
}

interface ProjectCardOption {
  key: string;
  title: string;
  subtitle: string;
  meta: string;
  color: "orange" | "blue" | "green" | "yellow" | "black";
}

type SaveStatus = "idle" | "saving" | "saved" | "local";

const WB_LS_PREFIX = "t3hub:wb:";
const WB_BOARDS_LS_KEY = "t3hub:wb:__boards";
const WB_LAST_ID_KEY = "t3hub:wb:__last_id";
const SAVE_DEBOUNCE_MS = 650;

function slugifyBoardId(raw: string, existingIds: Set<string>): string {
  const base =
    raw
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || `board-${Date.now().toString(36)}`;
  if (!existingIds.has(base)) return base;
  let n = 2;
  while (existingIds.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function isValidTldrawSnapshot(val: unknown): val is Partial<TLEditorSnapshot> | TLStoreSnapshot {
  if (!val || typeof val !== "object") return false;
  const obj = val as Record<string, unknown>;
  const doc =
    obj.document && typeof obj.document === "object"
      ? (obj.document as Record<string, unknown>)
      : obj;
  return Boolean(
    doc.store && typeof doc.store === "object" && doc.schema && typeof doc.schema === "object",
  );
}

function readLocalBoard(id: string): WhiteboardDoc | null {
  try {
    const raw = localStorage.getItem(WB_LS_PREFIX + id);
    if (raw) {
      const parsed = JSON.parse(raw) as WhiteboardDoc;
      if (parsed && typeof parsed === "object" && typeof parsed.id === "string") {
        return parsed;
      }
    }
  } catch {
    // ignore corrupted local cache
  }
  const peeked = hubPeek<{ board: WhiteboardDoc }>(`/api/whiteboards/${encodeURIComponent(id)}`);
  return peeked?.board ?? null;
}

function writeLocalBoard(doc: WhiteboardDoc): void {
  try {
    localStorage.setItem(WB_LS_PREFIX + doc.id, JSON.stringify(doc));
  } catch {
    // ignore localStorage quota errors
  }
  hubSeedCache(`/api/whiteboards/${encodeURIComponent(doc.id)}`, { board: doc });
}

function readLocalBoardList(): BoardSummaryItem[] {
  try {
    const raw = localStorage.getItem(WB_BOARDS_LS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as BoardSummaryItem[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // ignore
  }
  const peeked = hubPeek<{ boards: BoardSummaryItem[] }>("/api/whiteboards");
  if (peeked?.boards && peeked.boards.length > 0) return peeked.boards;
  return [{ id: "main", title: "Workspace board" }];
}

function writeLocalBoardList(list: BoardSummaryItem[]): void {
  try {
    localStorage.setItem(WB_BOARDS_LS_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

function readInitialBoardId(list: BoardSummaryItem[]): string {
  try {
    const last = localStorage.getItem(WB_LAST_ID_KEY)?.trim();
    if (last && list.some((b) => b.id === last)) return last;
  } catch {
    // ignore
  }
  return list[0]?.id ?? "main";
}

function extractBoardSummary(editor: Editor): { shapeCount: number; textSummary: string[] } {
  const shapes = editor.store
    .allRecords()
    .filter((rec): rec is TLShape => rec.typeName === "shape");
  const lines: string[] = [];
  for (const shape of shapes) {
    const props = shape.props as Record<string, unknown>;
    let text = "";
    if (props.richText && typeof props.richText === "object") {
      try {
        text = renderPlaintextFromRichText(editor, props.richText as TLRichText);
      } catch {
        text = "";
      }
    } else if (typeof props.text === "string") {
      text = props.text;
    } else if (typeof props.name === "string") {
      text = props.name;
    } else if (typeof props.url === "string") {
      text = props.url;
    }
    const normalized = text.replace(/\s+/g, " ").trim();
    if (normalized) {
      lines.push(`[${shape.type}] ${normalized.slice(0, 240)}`);
    }
  }
  return {
    shapeCount: shapes.length,
    textSummary: lines.slice(0, 120),
  };
}

function projectKindColor(
  kind: ProjectSourceAudit["kind"] | "project",
): "orange" | "blue" | "green" | "yellow" | "black" {
  if (kind === "web") return "orange";
  if (kind === "worker" || kind === "infra") return "blue";
  if (kind === "ai") return "green";
  if (kind === "game") return "yellow";
  return "black";
}

function seedStarterShapes(editor: Editor): void {
  editor.createShape({
    id: createShapeId(),
    type: "geo",
    x: 80,
    y: 96,
    props: {
      geo: "rectangle",
      w: 310,
      h: 120,
      color: "orange",
      fill: "semi",
      dash: "solid",
      size: "s",
      font: "sans",
      align: "start",
      verticalAlign: "middle",
      richText: toRichText(
        "Workspace Board\nSketch flows, architecture, or drop project cards from the header.",
      ),
    },
  });
  editor.createShape({
    id: createShapeId(),
    type: "note",
    x: 440,
    y: 96,
    props: {
      color: "yellow",
      size: "s",
      font: "sans",
      align: "start",
      verticalAlign: "middle",
      richText: toRichText(
        "Agent readable\nChanges auto-save to ~/.t3/customize-whiteboards with extracted text summaries.",
      ),
    },
  });
}

export function WhiteboardPage() {
  const storeProjects = useProjects();
  const [boards, setBoards] = useState<BoardSummaryItem[]>(() => readLocalBoardList());
  const [activeBoardId, setActiveBoardId] = useState<string>(() =>
    readInitialBoardId(readLocalBoardList()),
  );
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [newBoardTitle, setNewBoardTitle] = useState("");
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [auditProjects, setAuditProjects] = useState<ProjectSourceAudit[]>(
    () => hubPeek<ProjectsAuditResponse>("/api/projects/audit")?.projects ?? [],
  );
  const [hubProjects, setHubProjects] = useState<HubProjectItem[]>(
    () => hubPeek<{ projects: HubProjectItem[] }>("/api/projects")?.projects ?? [],
  );

  const editorRef = useRef<Editor | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const isHydratingRef = useRef(false);
  const hasUserEditedRef = useRef(false);
  const pendingRemoteDocRef = useRef<WhiteboardDoc | null>(null);
  const dropCounterRef = useRef(0);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const boardTitlesRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    const next = new Map<string, string>();
    for (const b of boards) next.set(b.id, b.title);
    boardTitlesRef.current = next;
  }, [boards]);

  const initialSnapshot = useMemo(() => {
    const cached = readLocalBoard(activeBoardId);
    if (cached && isValidTldrawSnapshot(cached.tldrawSnapshot)) {
      return cached.tldrawSnapshot;
    }
    return undefined;
  }, [activeBoardId]);

  const flushSave = useCallback((editor: Editor, boardId: string) => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    let snapshot: TLEditorSnapshot;
    try {
      snapshot = getSnapshot(editor.store);
    } catch {
      return;
    }
    const { shapeCount, textSummary } = extractBoardSummary(editor);
    const title = boardTitlesRef.current.get(boardId) ?? (boardId === "main" ? "Workspace board" : boardId);
    const doc: WhiteboardDoc = {
      id: boardId,
      title,
      updatedAt: new Date().toISOString(),
      tldrawSnapshot: snapshot,
      shapeCount,
      textSummary,
    };
    writeLocalBoard(doc);
    setSaveStatus("saving");
    void hubPut<{ board: WhiteboardDoc }>(`/api/whiteboards/${encodeURIComponent(boardId)}`, doc)
      .then(() => {
        setSaveStatus("saved");
      })
      .catch(() => {
        setSaveStatus("local");
      });
  }, []);

  const scheduleSave = useCallback(
    (editor: Editor, boardId: string) => {
      setSaveStatus("saving");
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        flushSave(editor, boardId);
      }, SAVE_DEBOUNCE_MS);
    },
    [flushSave],
  );

  const applyRemoteDoc = useCallback(
    (editor: Editor, boardId: string, doc: WhiteboardDoc) => {
      if (hasUserEditedRef.current) return;
      const local = readLocalBoard(boardId);
      const localHasSnap = Boolean(local && isValidTldrawSnapshot(local.tldrawSnapshot));
      const remoteHasSnap = isValidTldrawSnapshot(doc.tldrawSnapshot);

      if (remoteHasSnap) {
        const localMs = Date.parse(local?.updatedAt ?? "") || 0;
        const remoteMs = Date.parse(doc.updatedAt ?? "") || 0;
        if (!localHasSnap || remoteMs > localMs) {
          isHydratingRef.current = true;
          try {
            loadSnapshot(editor.store, doc.tldrawSnapshot);
          } catch {
            // ignore incompatible snapshot cleanly
          } finally {
            isHydratingRef.current = false;
          }
          writeLocalBoard(doc);
        }
        return;
      }

      if (!localHasSnap && boardId === "main" && editor.getCurrentPageShapeIds().size === 0) {
        isHydratingRef.current = true;
        try {
          seedStarterShapes(editor);
        } finally {
          isHydratingRef.current = false;
        }
        flushSave(editor, boardId);
      }
    },
    [flushSave],
  );

  // Fetch board list and top projects on mount
  useEffect(() => {
    let cancelled = false;
    void hubGet<{ boards: BoardSummaryItem[] }>("/api/whiteboards")
      .then((res) => {
        if (cancelled || !Array.isArray(res.boards) || res.boards.length === 0) return;
        setBoards((prev) => {
          const seen = new Set(res.boards.map((b) => b.id));
          const extras = prev.filter((b) => !seen.has(b.id));
          const merged = [...res.boards, ...extras];
          writeLocalBoardList(merged);
          return merged;
        });
      })
      .catch(() => {});

    void hubGet<ProjectsAuditResponse>("/api/projects/audit")
      .then((res) => {
        if (!cancelled && Array.isArray(res.projects)) {
          setAuditProjects(res.projects);
        }
      })
      .catch(() => {
        void hubGet<{ projects: HubProjectItem[] }>("/api/projects")
          .then((res) => {
            if (!cancelled && Array.isArray(res.projects)) {
              setHubProjects(res.projects);
            }
          })
          .catch(() => {});
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // Sync active board with backend whenever activeBoardId changes
  useEffect(() => {
    let cancelled = false;
    hasUserEditedRef.current = false;
    pendingRemoteDocRef.current = null;
    setSaveStatus("idle");

    try {
      localStorage.setItem(WB_LAST_ID_KEY, activeBoardId);
    } catch {
      // ignore
    }

    void hubGet<{ board: WhiteboardDoc }>(`/api/whiteboards/${encodeURIComponent(activeBoardId)}`)
      .then((res) => {
        if (cancelled || !res?.board) return;
        const doc = res.board;
        setBoards((prev) => {
          const exists = prev.some((b) => b.id === doc.id);
          const next = exists
            ? prev.map((b) => (b.id === doc.id ? { ...b, title: doc.title || b.title } : b))
            : [{ id: doc.id, title: doc.title || doc.id, updatedAt: doc.updatedAt }, ...prev];
          writeLocalBoardList(next);
          return next;
        });

        const editor = editorRef.current;
        if (editor) {
          applyRemoteDoc(editor, activeBoardId, doc);
        } else {
          pendingRemoteDocRef.current = doc;
        }
      })
      .catch(() => {
        // Offline fallback: if brand new main board with no local cache, seed cleanly once mounted
        const editor = editorRef.current;
        const local = readLocalBoard(activeBoardId);
        if (
          !cancelled &&
          editor &&
          activeBoardId === "main" &&
          (!local || !isValidTldrawSnapshot(local.tldrawSnapshot)) &&
          editor.getCurrentPageShapeIds().size === 0
        ) {
          isHydratingRef.current = true;
          try {
            seedStarterShapes(editor);
          } finally {
            isHydratingRef.current = false;
          }
          flushSave(editor, activeBoardId);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeBoardId, applyRemoteDoc, flushSave]);

  // Close project dropdown on outside click or Escape
  useEffect(() => {
    if (!projectMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(ev.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setProjectMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [projectMenuOpen]);

  const handleMount = useCallback(
    (editor: Editor) => {
      editorRef.current = editor;
      const mountedBoardId = activeBoardId;

      const syncColorScheme = () => {
        const isDark = document.documentElement.classList.contains("dark");
        editor.user.updateUserPreferences({ colorScheme: isDark ? "dark" : "light" });
      };
      syncColorScheme();

      const observer = new MutationObserver(syncColorScheme);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });

      if (pendingRemoteDocRef.current && pendingRemoteDocRef.current.id === mountedBoardId) {
        const doc = pendingRemoteDocRef.current;
        pendingRemoteDocRef.current = null;
        applyRemoteDoc(editor, mountedBoardId, doc);
      }

      const unlisten = editor.store.listen(
        () => {
          if (isHydratingRef.current) return;
          hasUserEditedRef.current = true;
          scheduleSave(editor, mountedBoardId);
        },
        { source: "user", scope: "document" },
      );

      return () => {
        observer.disconnect();
        unlisten();
        if (saveTimerRef.current !== null) {
          flushSave(editor, mountedBoardId);
        }
        if (editorRef.current === editor) {
          editorRef.current = null;
        }
      };
    },
    [activeBoardId, applyRemoteDoc, flushSave, scheduleSave],
  );

  const projectOptions = useMemo<ProjectCardOption[]>(() => {
    if (auditProjects.length > 0) {
      return auditProjects.slice(0, 18).map((p) => {
        const domain = p.domains[0] ?? "";
        const subtitleParts = [p.framework || p.kind, domain].filter(Boolean);
        const metaParts: string[] = [];
        if (p.cloudflare.requests7d > 0) {
          metaParts.push(`${fmtCompact(p.cloudflare.requests7d)} req/7d`);
        }
        if (p.activeThreads > 0) {
          metaParts.push(`${p.activeThreads} active`);
        } else if (p.recentThreads > 0) {
          metaParts.push(`${p.recentThreads} threads`);
        }
        return {
          key: p.projectId ?? p.slug,
          title: p.title,
          subtitle: subtitleParts.join(" · "),
          meta: metaParts.join(" · "),
          color: projectKindColor(p.kind),
        };
      });
    }

    if (hubProjects.length > 0) {
      return hubProjects.slice(0, 18).map((p) => ({
        key: p.id,
        title: p.title,
        subtitle: p.workspaceRoot ?? p.cwd ?? "",
        meta: "",
        color: "orange",
      }));
    }

    return storeProjects.slice(0, 18).map((p) => ({
      key: `${p.environmentId}:${p.id}`,
      title: p.title,
      subtitle: p.cwd,
      meta: "",
      color: "orange",
    }));
  }, [auditProjects, hubProjects, storeProjects]);

  const handleSelectBoard = (nextId: string) => {
    if (nextId === activeBoardId) return;
    if (editorRef.current && saveTimerRef.current !== null) {
      flushSave(editorRef.current, activeBoardId);
    }
    setActiveBoardId(nextId);
  };

  const handleCreateBoard = (e: FormEvent) => {
    e.preventDefault();
    const title = newBoardTitle.trim();
    if (!title) return;
    if (editorRef.current && saveTimerRef.current !== null) {
      flushSave(editorRef.current, activeBoardId);
    }
    const existingIds = new Set(boards.map((b) => b.id));
    const id = slugifyBoardId(title, existingIds);
    const now = new Date().toISOString();
    const newDoc: WhiteboardDoc = {
      id,
      title,
      updatedAt: now,
      shapeCount: 0,
      textSummary: [],
    };
    const nextList = [{ id, title, updatedAt: now }, ...boards];
    setBoards(nextList);
    writeLocalBoardList(nextList);
    writeLocalBoard(newDoc);
    void hubPut(`/api/whiteboards/${encodeURIComponent(id)}`, newDoc).catch(() => {});
    setNewBoardTitle("");
    setCreatingBoard(false);
    setActiveBoardId(id);
  };

  const handleDropProject = (proj: ProjectCardOption) => {
    const editor = editorRef.current;
    setProjectMenuOpen(false);
    if (!editor) return;

    const bounds = editor.getViewportPageBounds();
    const offset = (dropCounterRef.current % 6) * 24;
    dropCounterRef.current += 1;
    const cardW = 280;
    const cardH = 120;
    const x = Math.round(bounds.center.x - cardW / 2 + offset);
    const y = Math.round(bounds.center.y - cardH / 2 + offset);

    const lines = [proj.title];
    if (proj.subtitle) lines.push(proj.subtitle);
    if (proj.meta) lines.push(proj.meta);

    const id = createShapeId();
    editor.createShape({
      id,
      type: "geo",
      x,
      y,
      props: {
        geo: "rectangle",
        w: cardW,
        h: cardH,
        color: proj.color,
        fill: "semi",
        dash: "solid",
        size: "s",
        font: "sans",
        align: "start",
        verticalAlign: "middle",
        richText: toRichText(lines.join("\n")),
      },
    });
    editor.select(id);
  };

  const saveLabel =
    saveStatus === "saving"
      ? "Saving…"
      : saveStatus === "saved"
        ? "Saved"
        : saveStatus === "local"
          ? "Saved locally"
          : null;

  return (
    <SidebarInset className="flex h-dvh min-h-0 flex-col overflow-hidden bg-background text-foreground">
      <WorkspacePageHeader
        electron={isElectron}
        className="relative z-20 justify-between gap-2 border-b border-border/80 bg-background/95"
      >
        <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
          <span className="shrink-0 whitespace-nowrap font-semibold tracking-tight text-foreground">
            Whiteboard
          </span>
          <span className="shrink-0 text-muted-foreground/60">/</span>
          <select
            aria-label="Select whiteboard"
            value={activeBoardId}
            onChange={(e) => handleSelectBoard(e.target.value)}
            className="max-w-48 truncate rounded-md border border-border/85 bg-card px-2 py-1 text-[12px] font-medium text-foreground outline-none focus:border-foreground/40 [-webkit-app-region:no-drag]"
          >
            {boards.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title}
              </option>
            ))}
          </select>

          {creatingBoard ? (
            <form
              onSubmit={handleCreateBoard}
              className="flex items-center gap-1 [-webkit-app-region:no-drag]"
            >
              <input
                type="text"
                autoFocus
                value={newBoardTitle}
                onChange={(e) => setNewBoardTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setCreatingBoard(false);
                    setNewBoardTitle("");
                  }
                }}
                placeholder="Board name…"
                className="w-36 rounded-md border border-border bg-card px-2 py-1 text-[12px] text-foreground outline-none focus:border-foreground/40"
              />
              <button
                type="submit"
                className="rounded-md bg-[#d9480f] px-2 py-1 text-[11.5px] font-medium text-white hover:brightness-95"
              >
                Create
              </button>
              <button
                type="button"
                onClick={() => {
                  setCreatingBoard(false);
                  setNewBoardTitle("");
                }}
                className="rounded-md border border-border/85 bg-card px-2 py-1 text-[11.5px] text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setCreatingBoard(true)}
              className="shrink-0 rounded-md border border-border/85 bg-card px-2 py-1 text-[12px] font-medium text-foreground transition-colors hover:bg-muted/70 [-webkit-app-region:no-drag]"
            >
              + New board
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
          {saveLabel ? (
            <span className="text-[11.5px] font-medium tabular-nums text-muted-foreground">
              {saveLabel}
            </span>
          ) : null}

          <div ref={projectMenuRef} className="relative">
            <button
              type="button"
              onClick={() => setProjectMenuOpen((open) => !open)}
              className="inline-flex items-center gap-1.5 rounded-md border border-border/85 bg-card px-2.5 py-1 text-[12px] font-medium text-foreground transition-colors hover:bg-muted/70"
            >
              + Drop Project Card
            </button>

            {projectMenuOpen ? (
              <div
                role="menu"
                className="absolute right-0 top-full z-50 mt-1.5 w-72 overflow-hidden rounded-lg border border-border bg-card shadow-md"
              >
                <div className="border-b border-border/80 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
                  Top projects — click to drop on canvas
                </div>
                <div className="max-h-72 overflow-y-auto py-1">
                  {projectOptions.length === 0 ? (
                    <div className="px-3 py-2 text-[12px] text-muted-foreground">
                      No projects loaded yet.
                    </div>
                  ) : (
                    projectOptions.map((proj) => (
                      <button
                        key={proj.key}
                        type="button"
                        role="menuitem"
                        onClick={() => handleDropProject(proj)}
                        className="flex w-full flex-col gap-0.5 px-3 py-1.5 text-left transition-colors hover:bg-muted/70"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-[12px] font-semibold text-foreground">
                            {proj.title}
                          </span>
                          {proj.meta ? (
                            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                              {proj.meta}
                            </span>
                          ) : null}
                        </div>
                        {proj.subtitle ? (
                          <span className="truncate text-[11px] text-muted-foreground">
                            {proj.subtitle}
                          </span>
                        ) : null}
                      </button>
                    ))
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </WorkspacePageHeader>

      <div
        className="relative isolate min-h-0 w-full flex-1"
        style={{ position: "relative", flex: 1, minHeight: 0, width: "100%" }}
      >
        <Tldraw key={activeBoardId} snapshot={initialSnapshot} onMount={handleMount} />
      </div>
    </SidebarInset>
  );
}
