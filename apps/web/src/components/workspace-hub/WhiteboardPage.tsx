import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Excalidraw,
  convertToExcalidrawElements,
  getNonDeletedElements,
  getSceneVersion,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { isElectron } from "../../env";
import { useProjects } from "../../state/entities";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  hubGet,
  hubPeek,
  hubPut,
  type ProjectsAuditResponse,
  type WhiteboardDoc,
} from "./hubApi";
import { HubButton } from "./ui";

type BoardListItem = {
  id: string;
  title: string;
  updatedAt: string;
  nodeCount: number;
};

type ProjectCardOption = {
  id: string;
  title: string;
  subtitle: string;
};

type ExcalidrawEnvelope = {
  kind: "excalidraw-v1";
  elements: readonly OrderedExcalidrawElement[];
  appState?: {
    gridSize?: number | null;
    viewBackgroundColor?: string;
  };
};

type LocalBoardCache = {
  id: string;
  title: string;
  updatedAt: string;
  envelope: ExcalidrawEnvelope;
};

type SaveState = "idle" | "saving" | "saved" | "local";

const BOARD_LS_PREFIX = "t3hub:excalidraw:";
const LAST_BOARD_LS_KEY = "t3hub:wb:__last_id";
const BOARD_LIST_LS_KEY = "t3hub:wb:__boards";
const SAVE_DEBOUNCE_MS = 650;

function readDarkMode(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.classList.contains("dark");
}

function safeBoardId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned.slice(0, 64) || "main";
}

function isExcalidrawEnvelope(value: unknown): value is ExcalidrawEnvelope {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return rec.kind === "excalidraw-v1" && Array.isArray(rec.elements);
}

function readLocalBoard(id: string): LocalBoardCache | null {
  try {
    const raw = localStorage.getItem(BOARD_LS_PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalBoardCache;
    if (!parsed || !isExcalidrawEnvelope(parsed.envelope)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeLocalBoard(entry: LocalBoardCache): void {
  try {
    localStorage.setItem(BOARD_LS_PREFIX + entry.id, JSON.stringify(entry));
  } catch {
    // ignore storage quota errors
  }
}

function readLastBoardId(): string {
  try {
    const saved = localStorage.getItem(LAST_BOARD_LS_KEY)?.trim();
    return saved ? safeBoardId(saved) : "main";
  } catch {
    return "main";
  }
}

function writeLastBoardId(id: string): void {
  try {
    localStorage.setItem(LAST_BOARD_LS_KEY, id);
  } catch {
    // ignore
  }
}

function readCachedBoardList(): BoardListItem[] {
  const fromHub = hubPeek<{ boards: BoardListItem[] }>("/api/whiteboards");
  if (fromHub && Array.isArray(fromHub.boards) && fromHub.boards.length > 0) {
    return fromHub.boards;
  }
  try {
    const raw = localStorage.getItem(BOARD_LIST_LS_KEY);
    if (!raw) return [{ id: "main", title: "Workspace board", updatedAt: "", nodeCount: 0 }];
    const parsed = JSON.parse(raw) as BoardListItem[];
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch {
    // ignore
  }
  return [{ id: "main", title: "Workspace board", updatedAt: "", nodeCount: 0 }];
}

function writeCachedBoardList(boards: BoardListItem[]): void {
  try {
    localStorage.setItem(BOARD_LIST_LS_KEY, JSON.stringify(boards));
  } catch {
    // ignore
  }
}

function extractTextSummary(elements: readonly OrderedExcalidrawElement[]): {
  shapeCount: number;
  textSummary: string[];
} {
  const live = getNonDeletedElements(elements);
  const texts: string[] = [];
  for (const el of live) {
    if (el.type === "text" && typeof el.text === "string") {
      const cleaned = el.text.replace(/\s+/g, " ").trim();
      if (cleaned) texts.push(cleaned.slice(0, 240));
    }
  }
  return { shapeCount: live.length, textSummary: texts.slice(0, 200) };
}

function createStarterElements(): readonly OrderedExcalidrawElement[] {
  return convertToExcalidrawElements([
    {
      type: "rectangle",
      x: 120,
      y: 120,
      width: 280,
      height: 120,
      backgroundColor: "#fff4ec",
      strokeColor: "#d9480f",
      fillStyle: "solid",
      roughness: 0,
      roundness: { type: 3 },
      label: {
        text: "Workspace Board\nSketch flows or drop project cards",
        fontSize: 16,
        strokeColor: "#14161a",
      },
    },
    {
      type: "rectangle",
      x: 470,
      y: 120,
      width: 280,
      height: 120,
      backgroundColor: "#f1f5f9",
      strokeColor: "#475569",
      fillStyle: "solid",
      roughness: 0,
      roundness: { type: 3 },
      label: {
        text: "Agent Readable\nAuto-saved to ~/.t3/customize-whiteboards",
        fontSize: 16,
        strokeColor: "#14161a",
      },
    },
    {
      type: "arrow",
      x: 404,
      y: 180,
      width: 62,
      height: 0,
      strokeColor: "#64748b",
      roughness: 0,
    },
  ]);
}

function getInitialEnvelope(boardId: string): ExcalidrawEnvelope {
  const local = readLocalBoard(boardId);
  if (local) return local.envelope;
  const cachedDoc = hubPeek<WhiteboardDoc>(`/api/whiteboards/${encodeURIComponent(boardId)}`);
  if (cachedDoc && isExcalidrawEnvelope(cachedDoc.tldrawSnapshot)) {
    return cachedDoc.tldrawSnapshot;
  }
  if (boardId === "main") {
    return { kind: "excalidraw-v1", elements: createStarterElements() };
  }
  return { kind: "excalidraw-v1", elements: [] };
}

export function WhiteboardPage() {
  const storeProjects = useProjects();

  const [boards, setBoards] = useState<BoardListItem[]>(() => readCachedBoardList());
  const [activeBoardId, setActiveBoardId] = useState<string>(() => readLastBoardId());
  const [isDark, setIsDark] = useState<boolean>(() => readDarkMode());
  const [saveState, setSaveState] = useState<SaveState>("idle");

  // Inline new-board flow (Electron-safe, no window.prompt)
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [newBoardName, setNewBoardName] = useState("");
  const newBoardInputRef = useRef<HTMLInputElement | null>(null);

  // Project card dropdown
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const [auditProjects, setAuditProjects] = useState<ProjectCardOption[]>(() => {
    const cached = hubPeek<ProjectsAuditResponse>("/api/projects/audit");
    if (cached && Array.isArray(cached.projects) && cached.projects.length > 0) {
      return cached.projects.slice(0, 14).map((p) => ({
        id: p.projectId ?? p.slug,
        title: p.title,
        subtitle: p.domains[0] ?? p.framework ?? p.kind,
      }));
    }
    return [];
  });

  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const activeBoardIdRef = useRef(activeBoardId);
  const activeTitleRef = useRef<string>("Workspace board");
  const lastSavedVersionRef = useRef<number>(-1);
  const dirtyRef = useRef<boolean>(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dropOffsetRef = useRef<number>(0);

  const activeTitle = useMemo(() => {
    const hit = boards.find((b) => b.id === activeBoardId);
    return hit?.title || (activeBoardId === "main" ? "Workspace board" : activeBoardId);
  }, [boards, activeBoardId]);

  activeBoardIdRef.current = activeBoardId;
  activeTitleRef.current = activeTitle;

  const initialData = useMemo(() => {
    const env = getInitialEnvelope(activeBoardId);
    lastSavedVersionRef.current = getSceneVersion(env.elements);
    return {
      elements: env.elements,
      ...(typeof env.appState?.gridSize === "number"
        ? { appState: { gridSize: env.appState.gridSize } }
        : {}),
    };
  }, [activeBoardId]);

  const projectOptions = useMemo<ProjectCardOption[]>(() => {
    if (auditProjects.length > 0) return auditProjects;
    return storeProjects
      .filter((p) => p.archivedAt == null)
      .slice(0, 14)
      .map((p) => {
        const rec = p as unknown as {
          id: string;
          title?: string;
          name?: string;
          workspaceRoot?: string;
          cwd?: string;
        };
        const root = rec.workspaceRoot ?? rec.cwd ?? "";
        return {
          id: rec.id,
          title: rec.title ?? rec.name ?? "Project",
          subtitle: root.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? "Project",
        };
      });
  }, [auditProjects, storeProjects]);

  // Observe T3 Code light/dark class on <html>
  useEffect(() => {
    const syncTheme = () => setIsDark(readDarkMode());
    syncTheme();
    const obs = new MutationObserver(syncTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, []);

  // Load boards list + top projects in background
  useEffect(() => {
    let cancelled = false;
    void hubGet<{ boards: BoardListItem[] }>("/api/whiteboards")
      .then((res) => {
        if (cancelled || !Array.isArray(res.boards)) return;
        if (res.boards.length > 0) {
          setBoards(res.boards);
          writeCachedBoardList(res.boards);
        }
      })
      .catch(() => {});

    void hubGet<ProjectsAuditResponse>("/api/projects/audit")
      .then((res) => {
        if (cancelled || !Array.isArray(res.projects) || res.projects.length === 0) return;
        setAuditProjects(
          res.projects.slice(0, 14).map((p) => ({
            id: p.projectId ?? p.slug,
            title: p.title,
            subtitle: p.domains[0] ?? p.framework ?? p.kind,
          })),
        );
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, []);

  // Close project dropdown on outside click / Escape
  useEffect(() => {
    if (!projectMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProjectMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [projectMenuOpen]);

  useEffect(() => {
    if (creatingBoard) newBoardInputRef.current?.focus();
  }, [creatingBoard]);

  // Persist current board snapshot to localStorage + Hub API
  const persistCurrent = useCallback(
    async (
      boardId: string,
      title: string,
      elements: readonly OrderedExcalidrawElement[],
      gridSize?: number | null,
    ) => {
      const updatedAt = new Date().toISOString();
      const { shapeCount, textSummary } = extractTextSummary(elements);
      const envelope: ExcalidrawEnvelope = {
        kind: "excalidraw-v1",
        elements,
        appState: { gridSize: gridSize ?? null },
      };

      writeLocalBoard({ id: boardId, title, updatedAt, envelope });
      setBoards((prev) => {
        const idx = prev.findIndex((b) => b.id === boardId);
        const nextItem: BoardListItem = { id: boardId, title, updatedAt, nodeCount: shapeCount };
        const next = idx >= 0 ? prev.map((b, i) => (i === idx ? nextItem : b)) : [nextItem, ...prev];
        writeCachedBoardList(next);
        return next;
      });

      setSaveState("saving");
      try {
        const payload: WhiteboardDoc = {
          id: boardId,
          title,
          updatedAt,
          tldrawSnapshot: envelope,
          shapeCount,
          textSummary,
        };
        await hubPut<WhiteboardDoc>(`/api/whiteboards/${encodeURIComponent(boardId)}`, payload);
        if (activeBoardIdRef.current === boardId) {
          setSaveState("saved");
        }
      } catch {
        if (activeBoardIdRef.current === boardId) {
          setSaveState("local");
        }
      }
    },
    [],
  );

  // Sync latest remote board if newer than local copy (never clobber in-progress edits)
  useEffect(() => {
    let cancelled = false;
    const boardId = activeBoardId;
    dirtyRef.current = false;
    setSaveState("idle");

    void hubGet<WhiteboardDoc>(`/api/whiteboards/${encodeURIComponent(boardId)}`)
      .then((doc) => {
        if (cancelled || dirtyRef.current || activeBoardIdRef.current !== boardId) return;
        if (!isExcalidrawEnvelope(doc.tldrawSnapshot)) return;

        const local = readLocalBoard(boardId);
        const remoteMs = Date.parse(doc.updatedAt || "");
        const localMs = local ? Date.parse(local.updatedAt || "") : 0;
        if (local && Number.isFinite(localMs) && Number.isFinite(remoteMs) && localMs >= remoteMs) {
          return;
        }

        const api = apiRef.current;
        if (api) {
          const remoteEls = doc.tldrawSnapshot.elements;
          lastSavedVersionRef.current = getSceneVersion(remoteEls);
          api.updateScene({ elements: remoteEls });
        }
        writeLocalBoard({
          id: boardId,
          title: doc.title || activeTitleRef.current,
          updatedAt: doc.updatedAt || new Date().toISOString(),
          envelope: doc.tldrawSnapshot,
        });
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [activeBoardId]);

  const handleSceneChange = useCallback(
    (elements: readonly OrderedExcalidrawElement[], appState: { gridSize?: number | null }) => {
      const version = getSceneVersion(elements);
      if (version === lastSavedVersionRef.current) return;
      lastSavedVersionRef.current = version;
      dirtyRef.current = true;
      setSaveState("saving");

      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      const boardId = activeBoardIdRef.current;
      const title = activeTitleRef.current;
      const gridSize = appState.gridSize ?? null;
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        void persistCurrent(boardId, title, elements, gridSize);
      }, SAVE_DEBOUNCE_MS);
    },
    [persistCurrent],
  );

  const handleSelectBoard = (nextId: string) => {
    if (nextId === activeBoardId) return;
    if (saveTimerRef.current && apiRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      const els = apiRef.current.getSceneElements();
      void persistCurrent(activeBoardId, activeTitle, els, apiRef.current.getAppState().gridSize);
    }
    writeLastBoardId(nextId);
    setActiveBoardId(nextId);
  };

  const handleCreateBoard = () => {
    const trimmed = newBoardName.trim();
    if (!trimmed) {
      setCreatingBoard(false);
      return;
    }
    const id = safeBoardId(trimmed);
    const now = new Date().toISOString();
    const emptyEnv: ExcalidrawEnvelope = { kind: "excalidraw-v1", elements: [] };
    writeLocalBoard({ id, title: trimmed, updatedAt: now, envelope: emptyEnv });
    setBoards((prev) => {
      const next = prev.some((b) => b.id === id)
        ? prev.map((b) => (b.id === id ? { ...b, title: trimmed, updatedAt: now } : b))
        : [{ id, title: trimmed, updatedAt: now, nodeCount: 0 }, ...prev];
      writeCachedBoardList(next);
      return next;
    });
    setCreatingBoard(false);
    setNewBoardName("");
    writeLastBoardId(id);
    setActiveBoardId(id);
    void persistCurrent(id, trimmed, []);
  };

  const handleDropProjectCard = (proj: ProjectCardOption) => {
    setProjectMenuOpen(false);
    const api = apiRef.current;
    if (!api) return;

    const appState = api.getAppState();
    const offset = (dropOffsetRef.current % 6) * 28;
    dropOffsetRef.current += 1;

    const zoom = appState.zoom?.value || 1;
    const centerX = -(appState.scrollX || 0) + (appState.width || 900) / (2 * zoom) - 120 + offset;
    const centerY = -(appState.scrollY || 0) + (appState.height || 600) / (2 * zoom) - 52 + offset;

    const cardElements = convertToExcalidrawElements([
      {
        type: "rectangle",
        x: Math.round(centerX),
        y: Math.round(centerY),
        width: 240,
        height: 96,
        backgroundColor: isDark ? "#23293d" : "#fff4ec",
        strokeColor: "#f05a1f",
        fillStyle: "solid",
        roughness: 0,
        roundness: { type: 3 },
        label: {
          text: `${proj.title}\n${proj.subtitle}`,
          fontSize: 16,
          strokeColor: isDark ? "#f1f5f9" : "#14161a",
        },
      },
    ]);

    const existing = api.getSceneElements();
    const nextElements = [...existing, ...cardElements];
    api.updateScene({ elements: nextElements });
    lastSavedVersionRef.current = getSceneVersion(nextElements);
    dirtyRef.current = true;
    void persistCurrent(activeBoardIdRef.current, activeTitleRef.current, nextElements, appState.gridSize);
  };

  const saveLabel =
    saveState === "saving"
      ? "Saving…"
      : saveState === "saved"
        ? "Saved"
        : saveState === "local"
          ? "Saved locally"
          : "";

  return (
    <SidebarInset className="flex h-dvh min-h-0 flex-col overflow-hidden bg-background text-foreground">
      <WorkspacePageHeader electron={isElectron} className="z-20 shrink-0 border-b border-border bg-background">
        <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-sm font-semibold tracking-tight text-foreground">
              Whiteboard
            </span>
            <span className="text-muted-foreground/50">/</span>
            <select
              aria-label="Select whiteboard"
              value={activeBoardId}
              onChange={(e) => handleSelectBoard(e.target.value)}
              className="max-w-48 truncate rounded-md border border-border bg-card px-2 py-1 text-xs font-medium text-foreground focus:outline-none"
            >
              {boards.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </select>

            {creatingBoard ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleCreateBoard();
                }}
                className="flex items-center gap-1"
              >
                <input
                  ref={newBoardInputRef}
                  type="text"
                  value={newBoardName}
                  onChange={(e) => setNewBoardName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setCreatingBoard(false);
                      setNewBoardName("");
                    }
                  }}
                  placeholder="Board name…"
                  className="w-36 rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground focus:outline-none"
                />
                <HubButton variant="primary" onClick={handleCreateBoard}>
                  Create
                </HubButton>
                <HubButton
                  onClick={() => {
                    setCreatingBoard(false);
                    setNewBoardName("");
                  }}
                >
                  Cancel
                </HubButton>
              </form>
            ) : (
              <HubButton onClick={() => setCreatingBoard(true)}>+ New board</HubButton>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {saveLabel ? (
              <span className="text-[11.5px] text-muted-foreground">{saveLabel}</span>
            ) : null}

            <div ref={projectMenuRef} className="relative">
              <HubButton onClick={() => setProjectMenuOpen((v) => !v)}>
                + Drop Project Card
              </HubButton>
              {projectMenuOpen ? (
                <div className="absolute right-0 top-full z-50 mt-1.5 max-h-72 w-60 overflow-y-auto rounded-lg border border-border bg-card p-1 shadow-lg">
                  {projectOptions.length === 0 ? (
                    <div className="px-2.5 py-2 text-xs text-muted-foreground">
                      No projects available
                    </div>
                  ) : (
                    projectOptions.map((proj) => (
                      <button
                        key={proj.id}
                        type="button"
                        onClick={() => handleDropProjectCard(proj)}
                        className="flex w-full flex-col rounded-md px-2.5 py-1.5 text-left transition-colors hover:bg-muted"
                      >
                        <span className="truncate text-xs font-medium text-foreground">
                          {proj.title}
                        </span>
                        <span className="truncate text-[10.5px] text-muted-foreground">
                          {proj.subtitle}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </WorkspacePageHeader>

      <div
        className="relative isolate min-h-0 w-full flex-1"
        style={{ position: "relative", flex: 1, minHeight: 0, width: "100%" }}
      >
        <Excalidraw
          key={activeBoardId}
          excalidrawAPI={(api) => {
            apiRef.current = api;
          }}
          theme={isDark ? "dark" : "light"}
          initialData={initialData}
          onChange={handleSceneChange}
          UIOptions={{
            canvasActions: {
              loadScene: true,
              export: { saveFileToDisk: true },
              saveToActiveFile: false,
            },
          }}
        />
      </div>
    </SidebarInset>
  );
}
