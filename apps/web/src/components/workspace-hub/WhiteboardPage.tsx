import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Excalidraw,
  convertToExcalidrawElements,
  getNonDeletedElements,
  getSceneVersion,
  restoreElements,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { Check, Copy, Terminal } from "lucide-react";
import { isElectron } from "../../env";
import { useProjects } from "../../state/entities";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  getHubApiBase,
  hubGet,
  hubPeek,
  hubPut,
  type ProjectsAuditResponse,
  type WhiteboardDoc,
} from "./hubApi";
import { HubButton } from "./ui";
import {
  registerAfterReloadSnapshot,
  registerReloadSnapshotParticipant,
} from "../../lib/reloadSnapshot";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  WhiteboardComposerBar,
  type AgentRunRecord,
  type UsedThreadRef,
  type WhiteboardModelOption,
} from "./WhiteboardComposerBar";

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

type WhiteboardModelsResponse = {
  defaultModel: string;
  models: WhiteboardModelOption[];
};

type WhiteboardAgentResponse = {
  ok: boolean;
  error?: string;
  reply: string;
  model: string;
  durationMs: number;
  opsApplied: string[] | number;
  elementsAdded: number;
  usedThreads?: UsedThreadRef[];
  board?: WhiteboardDoc;
  chat?: AgentRunRecord[];
};

type WhiteboardChatResponse = {
  boardId: string;
  turns: AgentRunRecord[];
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

type WhiteboardCameraSnapshot = {
  boardId: string;
  scrollX: number;
  scrollY: number;
  zoom: number;
};

const BOARD_LS_PREFIX = "t3hub:excalidraw:";
const LAST_BOARD_LS_KEY = "t3hub:wb:__last_id";
const BOARD_LIST_LS_KEY = "t3hub:wb:__boards";
const BAR_PINNED_LS_KEY = "t3hub:wb:bar-pinned";
const MODEL_LS_KEY = "t3hub:wb:model:v2";
const HISTORY_LS_PREFIX = "t3hub:wb:history:";
const SAVE_DEBOUNCE_MS = 650;
const DEFAULT_MODEL_ID = "gemini-3.5-flash-lite";

const EXCALIDRAW_UI_OPTIONS = {
  canvasActions: {
    loadScene: true,
    export: { saveFileToDisk: true },
    saveToActiveFile: false,
  },
} as const;

const FALLBACK_MODELS: WhiteboardModelOption[] = [
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite (1.1s · Fast)", speed: "fast" },
  { id: "muse-ember-1.1", label: "Muse Ember 1.1 (Free · 1.9s)", speed: "fast" },
  { id: "gemini-3-flash-preview", label: "Gemini 3 Flash (2.8s)", speed: "fast" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (No Think)", speed: "fast" },
  { id: "gpt-5.6-luna", label: "GPT 5.6 Luna (Low)", speed: "fast" },
  { id: "gpt-6.3-astra", label: "GPT 6.3 Astra" },
];

const ExcalidrawCanvasHost = memo(function ExcalidrawCanvasHost({
  boardId,
  theme,
  initialData,
  onAPI,
  onChange,
}: {
  boardId: string;
  theme: "dark" | "light";
  initialData: {
    elements: readonly OrderedExcalidrawElement[];
    appState?: { gridSize: number };
  };
  onAPI: (api: ExcalidrawImperativeAPI) => void;
  onChange: (
    elements: readonly OrderedExcalidrawElement[],
    appState: { gridSize?: number | null },
  ) => void;
}) {
  return (
    <Excalidraw
      key={boardId}
      excalidrawAPI={onAPI}
      theme={theme}
      initialData={initialData}
      onChange={onChange}
      UIOptions={EXCALIDRAW_UI_OPTIONS}
    />
  );
});

function createClientId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `wb-${crypto.randomUUID()}`;
    }
  } catch {
    // fallback below
  }
  return `wb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readBarPinned(): boolean {
  try {
    const raw = localStorage.getItem(BAR_PINNED_LS_KEY);
    if (raw === "0" || raw === "false") return false;
    return true;
  } catch {
    return true;
  }
}

function writeBarPinned(pinned: boolean): void {
  try {
    localStorage.setItem(BAR_PINNED_LS_KEY, pinned ? "true" : "false");
  } catch {
    // ignore
  }
}

function readCachedModels(): WhiteboardModelOption[] {
  const cached = hubPeek<WhiteboardModelsResponse>("/api/whiteboards/models");
  if (cached && Array.isArray(cached.models) && cached.models.length > 0) {
    return cached.models;
  }
  return FALLBACK_MODELS;
}

function readStickyModel(): string {
  try {
    const saved = localStorage.getItem(MODEL_LS_KEY)?.trim();
    if (saved) return saved;
  } catch {
    // ignore
  }
  const cached = hubPeek<WhiteboardModelsResponse>("/api/whiteboards/models");
  return cached?.defaultModel?.trim() || DEFAULT_MODEL_ID;
}

function writeStickyModel(modelId: string): void {
  try {
    localStorage.setItem(MODEL_LS_KEY, modelId);
  } catch {
    // ignore
  }
}

function readBoardHistory(boardId: string): AgentRunRecord[] {
  try {
    const raw = localStorage.getItem(HISTORY_LS_PREFIX + boardId);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as AgentRunRecord[];
    return Array.isArray(parsed) ? parsed.slice(-12) : [];
  } catch {
    return [];
  }
}

function writeBoardHistory(boardId: string, records: AgentRunRecord[]): void {
  try {
    localStorage.setItem(HISTORY_LS_PREFIX + boardId, JSON.stringify(records.slice(-12)));
  } catch {
    // ignore
  }
}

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

function unwrapBoard(
  res: WhiteboardDoc | { board?: WhiteboardDoc } | null | undefined,
): WhiteboardDoc | null {
  if (!res || typeof res !== "object") return null;
  if ("board" in res && res.board && typeof res.board === "object") return res.board;
  return res as WhiteboardDoc;
}

function getInitialEnvelope(boardId: string): ExcalidrawEnvelope {
  const local = readLocalBoard(boardId);
  if (local) return local.envelope;
  const cachedDoc = unwrapBoard(
    hubPeek<WhiteboardDoc | { board?: WhiteboardDoc }>(
      `/api/whiteboards/${encodeURIComponent(boardId)}`,
    ),
  );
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

  // Project card dropdown & API / MCP popover
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const [apiMenuOpen, setApiMenuOpen] = useState(false);
  const apiMenuRef = useRef<HTMLDivElement | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sticky prompt bar & whiteboard agent state
  const [barPinned, setBarPinned] = useState<boolean>(() => readBarPinned());
  const [models, setModels] = useState<WhiteboardModelOption[]>(() => readCachedModels());
  const [selectedModel, setSelectedModel] = useState<string>(() => readStickyModel());
  const [agentRunning, setAgentRunning] = useState<boolean>(false);
  const [runningModel, setRunningModel] = useState<string>("");
  const [agentError, setAgentError] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<AgentRunRecord | null>(null);
  const [runHistory, setRunHistory] = useState<AgentRunRecord[]>(() =>
    readBoardHistory(readLastBoardId()),
  );
  const agentAbortRef = useRef<AbortController | null>(null);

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

  const clientIdRef = useRef<string>("");
  if (!clientIdRef.current) {
    clientIdRef.current = createClientId();
  }

  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const pendingRemoteRef = useRef<{
    boardId: string;
    elements: readonly OrderedExcalidrawElement[];
    scroll: boolean;
  } | null>(null);
  const activeBoardIdRef = useRef(activeBoardId);
  const activeTitleRef = useRef<string>("Workspace board");
  const lastSavedVersionRef = useRef<number>(-1);
  const suppressEchoUntilRef = useRef<number>(0);
  const dirtyRef = useRef<boolean>(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSaveRef = useRef<{
    boardId: string;
    title: string;
    elements: readonly OrderedExcalidrawElement[];
    gridSize?: number | null;
  } | null>(null);
  const pendingCameraRef = useRef<WhiteboardCameraSnapshot | null>(null);
  const dropOffsetRef = useRef<number>(0);

  // Writes the debounced snapshot synchronously, so the last strokes before an
  // unmount or reload reach localStorage instead of dying with the timer.
  const flushPendingBoardSave = useStableCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    writeLocalBoard({
      id: pending.boardId,
      title: pending.title,
      updatedAt: new Date().toISOString(),
      envelope: {
        kind: "excalidraw-v1",
        elements: pending.elements,
        appState: { gridSize: pending.gridSize ?? null },
      },
    });
  });

  const applyPendingCamera = useStableCallback((api: ExcalidrawImperativeAPI) => {
    const camera = pendingCameraRef.current;
    if (!camera || camera.boardId !== activeBoardIdRef.current) return;
    pendingCameraRef.current = null;
    const zoom = api.getAppState().zoom;
    api.updateScene({
      appState: {
        scrollX: camera.scrollX,
        scrollY: camera.scrollY,
        zoom: { ...zoom, value: camera.zoom as typeof zoom.value },
      },
    });
  });

  const activeTitle = useMemo(() => {
    const hit = boards.find((b) => b.id === activeBoardId);
    return hit?.title || (activeBoardId === "main" ? "Workspace board" : activeBoardId);
  }, [boards, activeBoardId]);

  activeBoardIdRef.current = activeBoardId;
  activeTitleRef.current = activeTitle;

  const modelOptions = useMemo<WhiteboardModelOption[]>(() => {
    if (models.some((m) => m.id === selectedModel)) return models;
    return [{ id: selectedModel, label: selectedModel }, ...models];
  }, [models, selectedModel]);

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

  // Load boards list, top projects, and available whiteboard models in background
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

    void hubGet<WhiteboardModelsResponse>("/api/whiteboards/models")
      .then((res) => {
        if (cancelled || !Array.isArray(res.models) || res.models.length === 0) return;
        setModels(res.models);
        let hasSaved = false;
        try {
          hasSaved = Boolean(localStorage.getItem(MODEL_LS_KEY)?.trim());
        } catch {
          hasSaved = false;
        }
        if (!hasSaved && res.defaultModel?.trim()) {
          setSelectedModel(res.defaultModel.trim());
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, []);

  // Cleanup timers and in-flight agent requests on unmount
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes the pending board save to localStorage and aborts in-flight agent requests on unmount
  useEffect(() => {
    return () => {
      agentAbortRef.current?.abort();
      agentAbortRef.current = null;
      flushPendingBoardSave();
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [flushPendingBoardSave]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the pending-save flush with the reload snapshot while mounted
  useEffect(() => registerAfterReloadSnapshot(flushPendingBoardSave), [flushPendingBoardSave]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the camera reload participant while mounted
  useEffect(
    () =>
      registerReloadSnapshotParticipant<WhiteboardCameraSnapshot>("whiteboard-camera", {
        capture: () => {
          const api = apiRef.current;
          if (!api) return undefined;
          const appState = api.getAppState();
          return {
            boardId: activeBoardIdRef.current,
            scrollX: appState.scrollX,
            scrollY: appState.scrollY,
            zoom: appState.zoom?.value ?? 1,
          };
        },
        restore: (camera) => {
          if (
            !camera ||
            typeof camera !== "object" ||
            typeof camera.boardId !== "string" ||
            typeof camera.scrollX !== "number" ||
            !Number.isFinite(camera.scrollX) ||
            typeof camera.scrollY !== "number" ||
            !Number.isFinite(camera.scrollY) ||
            typeof camera.zoom !== "number" ||
            !Number.isFinite(camera.zoom) ||
            camera.zoom <= 0
          ) {
            return;
          }
          pendingCameraRef.current = camera;
          const api = apiRef.current;
          if (api) applyPendingCamera(api);
        },
      }),
    [applyPendingCamera],
  );

  // Close header popovers on outside click / Escape
  useEffect(() => {
    if (!projectMenuOpen && !apiMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (projectMenuOpen && projectMenuRef.current && !projectMenuRef.current.contains(target)) {
        setProjectMenuOpen(false);
      }
      if (apiMenuOpen && apiMenuRef.current && !apiMenuRef.current.contains(target)) {
        setApiMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setProjectMenuOpen(false);
        setApiMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [projectMenuOpen, apiMenuOpen]);

  useEffect(() => {
    if (creatingBoard) newBoardInputRef.current?.focus();
  }, [creatingBoard]);

  // Persist current board snapshot to localStorage + Hub API (tagged with clientId for SSE echo suppression)
  const persistCurrent = useCallback(
    async (
      boardId: string,
      title: string,
      elements: readonly OrderedExcalidrawElement[],
      gridSize?: number | null,
    ) => {
      if (pendingSaveRef.current?.boardId === boardId) pendingSaveRef.current = null;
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
        const next =
          idx >= 0 ? prev.map((b, i) => (i === idx ? nextItem : b)) : [nextItem, ...prev];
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
        const path = `/api/whiteboards/${encodeURIComponent(boardId)}?clientId=${encodeURIComponent(clientIdRef.current)}`;
        await hubPut<WhiteboardDoc>(path, payload);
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

  // Apply an incoming board snapshot (from SSE or direct agent response) without echo-saving
  const applyIncomingBoard = useCallback(
    (doc: WhiteboardDoc, opts?: { scrollIfAdded?: boolean; forceScroll?: boolean }) => {
      if (!isExcalidrawEnvelope(doc.tldrawSnapshot)) return;
      const boardId = doc.id || activeBoardIdRef.current;
      const remoteEls = doc.tldrawSnapshot.elements;
      const updatedAt = doc.updatedAt || new Date().toISOString();
      const title = doc.title || activeTitleRef.current;
      const { shapeCount } = extractTextSummary(remoteEls);

      writeLocalBoard({
        id: boardId,
        title,
        updatedAt,
        envelope: doc.tldrawSnapshot,
      });

      setBoards((prev) => {
        const idx = prev.findIndex((b) => b.id === boardId);
        const nextItem: BoardListItem = { id: boardId, title, updatedAt, nodeCount: shapeCount };
        const next =
          idx >= 0 ? prev.map((b, i) => (i === idx ? nextItem : b)) : [nextItem, ...prev];
        writeCachedBoardList(next);
        return next;
      });

      if (activeBoardIdRef.current !== boardId) return;

      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      pendingSaveRef.current = null;

      const restored = restoreElements(remoteEls, null) as readonly OrderedExcalidrawElement[];
      const api = apiRef.current;
      const nextVersion = getSceneVersion(restored);
      if (api) {
        const currentEls = api.getSceneElements();
        const prevCount = getNonDeletedElements(currentEls).length;
        const nextCount = getNonDeletedElements(restored).length;
        const currentVersion = getSceneVersion(currentEls);

        lastSavedVersionRef.current = nextVersion;
        if (currentVersion !== nextVersion) {
          suppressEchoUntilRef.current = performance.now() + 450;
          api.updateScene({ elements: restored });
          // NEVER hijack user's camera on 2nd/3rd edits — only auto-frame when going from empty -> first drawing
          if (prevCount === 0 && nextCount > 0 && opts?.scrollIfAdded) {
            requestAnimationFrame(() => {
              apiRef.current?.scrollToContent(restored, {
                fitToViewport: true,
                animate: false,
              });
            });
          }
        }
      } else {
        pendingRemoteRef.current = { boardId, elements: restored, scroll: true };
      }

      dirtyRef.current = false;
      setSaveState("saved");
    },
    [],
  );

  // Subscribe to live board SSE events (agent, CLI tools/canvas.ts, or canvas MCP)
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const boardId = activeBoardId;
    const url = `${getHubApiBase()}/api/whiteboards/${encodeURIComponent(boardId)}/events`;
    const es = new EventSource(url);

    const onBoardUpdated = (evt: Event) => {
      if (activeBoardIdRef.current !== boardId) return;
      try {
        const msg = evt as MessageEvent<string>;
        const payload = JSON.parse(String(msg.data || "{}")) as {
          board?: WhiteboardDoc;
          source?: string;
          clientId?: string;
        };
        const myId = clientIdRef.current;
        if (payload.clientId === myId || payload.source === myId) return;
        if (payload.board) {
          applyIncomingBoard(payload.board, { scrollIfAdded: true });
        }
      } catch {
        // ignore malformed SSE payloads
      }
    };

    es.addEventListener("board_updated", onBoardUpdated);
    return () => {
      es.removeEventListener("board_updated", onBoardUpdated);
      es.close();
    };
  }, [activeBoardId, applyIncomingBoard]);

  // Sync latest remote board if newer than local copy + load board prompt history
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes the outgoing board's pending save when the board changes or unmounts
  useEffect(() => {
    let cancelled = false;
    const boardId = activeBoardId;
    dirtyRef.current = false;
    setSaveState("idle");

    agentAbortRef.current?.abort();
    agentAbortRef.current = null;
    setAgentRunning(false);
    setAgentError(null);
    setLastRun(null);
    setRunHistory(readBoardHistory(boardId));

    // Hydrate server-persisted hidden conversation for this board
    void hubGet<WhiteboardChatResponse>(`/api/whiteboards/${encodeURIComponent(boardId)}/chat`)
      .then((chatRes) => {
        if (cancelled || activeBoardIdRef.current !== boardId) return;
        if (Array.isArray(chatRes?.turns)) {
          setRunHistory(chatRes.turns);
          writeBoardHistory(boardId, chatRes.turns);
        }
      })
      .catch(() => {});

    void hubGet<WhiteboardDoc | { board?: WhiteboardDoc }>(
      `/api/whiteboards/${encodeURIComponent(boardId)}`,
    )
      .then((raw) => {
        const doc = unwrapBoard(raw);
        if (!doc || cancelled || dirtyRef.current || activeBoardIdRef.current !== boardId) return;
        if (!isExcalidrawEnvelope(doc.tldrawSnapshot)) return;

        const local = readLocalBoard(boardId);
        const remoteMs = Date.parse(doc.updatedAt || "");
        const localMs = local ? Date.parse(local.updatedAt || "") : 0;
        if (local && Number.isFinite(localMs) && Number.isFinite(remoteMs) && localMs >= remoteMs) {
          return;
        }

        const restored = restoreElements(
          doc.tldrawSnapshot.elements,
          null,
        ) as readonly OrderedExcalidrawElement[];
        const api = apiRef.current;
        if (api) {
          const prevCount = getNonDeletedElements(api.getSceneElements()).length;
          lastSavedVersionRef.current = getSceneVersion(restored);
          suppressEchoUntilRef.current = performance.now() + 450;
          api.updateScene({ elements: restored });
          if (prevCount === 0 && restored.length > 0) {
            requestAnimationFrame(() => {
              apiRef.current?.scrollToContent(restored, { fitToViewport: true, animate: false });
            });
          }
        } else {
          pendingRemoteRef.current = { boardId, elements: restored, scroll: true };
        }
        writeLocalBoard({
          id: boardId,
          title: doc.title || activeTitleRef.current,
          updatedAt: doc.updatedAt || new Date().toISOString(),
          envelope: { ...doc.tldrawSnapshot, elements: restored },
        });
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      flushPendingBoardSave();
    };
  }, [activeBoardId, flushPendingBoardSave]);

  const handleSceneChange = useCallback(
    (elements: readonly OrderedExcalidrawElement[], appState: { gridSize?: number | null }) => {
      const version = getSceneVersion(elements);
      if (version === lastSavedVersionRef.current) return;
      if (performance.now() < suppressEchoUntilRef.current) {
        // Ignore stale pre-updateScene / hydration echo frames emitted by Excalidraw
        return;
      }
      lastSavedVersionRef.current = version;
      dirtyRef.current = true;
      setSaveState("saving");

      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      const boardId = activeBoardIdRef.current;
      const title = activeTitleRef.current;
      const gridSize = appState.gridSize ?? null;
      pendingSaveRef.current = { boardId, title, elements, gridSize };
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        pendingSaveRef.current = null;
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
    void persistCurrent(
      activeBoardIdRef.current,
      activeTitleRef.current,
      nextElements,
      appState.gridSize,
    );
  };

  const handleModelChange = (nextModel: string) => {
    setSelectedModel(nextModel);
    writeStickyModel(nextModel);
  };

  const handleTogglePin = () => {
    setBarPinned((prev) => {
      const next = !prev;
      writeBarPinned(next);
      return next;
    });
  };

  const handleStopAgent = () => {
    agentAbortRef.current?.abort();
    agentAbortRef.current = null;
    setAgentRunning(false);
  };

  const handleExcalidrawAPI = useStableCallback((api: ExcalidrawImperativeAPI) => {
    apiRef.current = api;
    const pending = pendingRemoteRef.current;
    if (pending && pending.boardId === activeBoardIdRef.current) {
      pendingRemoteRef.current = null;
      lastSavedVersionRef.current = getSceneVersion(pending.elements);
      suppressEchoUntilRef.current = performance.now() + 450;
      api.updateScene({ elements: pending.elements });
      if (pending.scroll && pending.elements.length > 0) {
        requestAnimationFrame(() => {
          api.scrollToContent(pending.elements, { fitToViewport: true, animate: false });
        });
      }
    }
    applyPendingCamera(api);
  });

  const handleFitView = useCallback(() => {
    const api = apiRef.current;
    if (!api) return;
    const live = getNonDeletedElements(api.getSceneElements());
    if (live.length > 0) {
      api.scrollToContent(live, { fitToViewport: true, animate: true });
    }
  }, []);

  const runAgentPrompt = useCallback(
    async (rawPrompt: string): Promise<boolean> => {
      const trimmed = rawPrompt.trim();
      if (!trimmed || agentRunning) return false;

      const boardId = activeBoardIdRef.current;
      const model = selectedModel || DEFAULT_MODEL_ID;

      // Flush ANY pending or dirty manual canvas edits before the agent reads the board
      if ((saveTimerRef.current || dirtyRef.current) && apiRef.current) {
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        await persistCurrent(
          boardId,
          activeTitleRef.current,
          apiRef.current.getSceneElements(),
          apiRef.current.getAppState().gridSize,
        );
      }

      const controller = new AbortController();
      agentAbortRef.current = controller;
      setAgentRunning(true);
      setRunningModel(model);
      setAgentError(null);

      const startedAt = performance.now();
      try {
        const res = await fetch(
          `${getHubApiBase()}/api/whiteboards/${encodeURIComponent(boardId)}/agent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-client-id": clientIdRef.current,
            },
            body: JSON.stringify({
              prompt: trimmed,
              model,
              clientId: clientIdRef.current,
            }),
            signal: controller.signal,
          },
        );

        let data: WhiteboardAgentResponse | null = null;
        try {
          data = (await res.json()) as WhiteboardAgentResponse;
        } catch {
          data = null;
        }

        if (!res.ok || !data?.ok) {
          throw new Error(data?.error || `Agent request failed (${res.status})`);
        }

        if (data.board) {
          // Only auto-frame when transitioning from an empty board -> first diagram
          applyIncomingBoard(data.board, { scrollIfAdded: true });
        }

        const fallbackRecord: AgentRunRecord = {
          id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          prompt: trimmed,
          reply: data.reply || "",
          model: data.model || model,
          durationMs: Number.isFinite(data.durationMs)
            ? data.durationMs
            : Math.round(performance.now() - startedAt),
          opsApplied: data.opsApplied ?? [],
          elementsAdded: Number(data.elementsAdded) || 0,
          usedThreads: Array.isArray(data.usedThreads) ? data.usedThreads : [],
          ok: true,
          at: Date.now(),
        };

        const serverTurns = Array.isArray(data.chat) && data.chat.length > 0 ? data.chat : null;
        if (activeBoardIdRef.current === boardId) {
          if (serverTurns) {
            writeBoardHistory(boardId, serverTurns);
            setRunHistory(serverTurns);
            setLastRun(serverTurns[serverTurns.length - 1] ?? fallbackRecord);
          } else {
            setRunHistory((prev) => {
              const next = [...prev, fallbackRecord].slice(-30);
              writeBoardHistory(boardId, next);
              return next;
            });
            setLastRun(fallbackRecord);
          }
        }
        return true;
      } catch (err) {
        if (controller.signal.aborted) return false;
        if (activeBoardIdRef.current === boardId) {
          const message = err instanceof Error ? err.message : "Whiteboard agent failed";
          setAgentError(message);
        }
        return false;
      } finally {
        if (agentAbortRef.current === controller) {
          agentAbortRef.current = null;
        }
        if (activeBoardIdRef.current === boardId) {
          setAgentRunning(false);
        }
      }
    },
    [agentRunning, applyIncomingBoard, persistCurrent, selectedModel],
  );

  const handleClearHistory = useCallback(() => {
    const boardId = activeBoardIdRef.current;
    setRunHistory([]);
    setLastRun(null);
    writeBoardHistory(boardId, []);
    void fetch(`${getHubApiBase()}/api/whiteboards/${encodeURIComponent(boardId)}/chat`, {
      method: "DELETE",
    }).catch(() => {});
  }, []);

  const copyText = useCallback((key: string, text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopiedKey(null);
      copyTimerRef.current = null;
    }, 1600);
  }, []);

  const cliCommand = `bun tools/canvas.ts draw --board ${activeBoardId} "Draw a system diagram"`;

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
      <WorkspacePageHeader
        electron={isElectron}
        className="z-20 shrink-0 border-b border-border bg-background"
      >
        <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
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

          <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
            {saveLabel ? (
              <span className="text-[11.5px] text-muted-foreground">{saveLabel}</span>
            ) : null}

            <div ref={apiMenuRef} className="relative">
              <HubButton
                onClick={() => {
                  setProjectMenuOpen(false);
                  setApiMenuOpen((v) => !v);
                }}
              >
                <Terminal className="size-3.5 text-muted-foreground" />
                <span>API / MCP</span>
              </HubButton>
              {apiMenuOpen ? (
                <div className="absolute right-0 top-full z-50 mt-1.5 w-80 rounded-lg border border-border bg-card p-3 shadow-lg">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      CLI &amp; MCP Access
                    </span>
                    <span className="truncate text-[11px] text-muted-foreground">
                      board: {activeBoardId}
                    </span>
                  </div>

                  <div className="mt-2.5 space-y-2.5">
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <span className="text-[11px] font-medium text-muted-foreground">
                          CLI draw command
                        </span>
                        <button
                          type="button"
                          onClick={() => copyText("cli", cliCommand)}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          {copiedKey === "cli" ? (
                            <>
                              <Check className="size-3 text-emerald-500" />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="size-3" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>
                      <pre className="overflow-x-auto rounded-md bg-muted/75 px-2.5 py-1.5 font-mono text-[11px] leading-snug text-foreground">
                        {cliCommand}
                      </pre>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2">
                      <div className="min-w-0">
                        <div className="text-[11px] font-medium text-muted-foreground">
                          MCP server name
                        </div>
                        <code className="font-mono text-xs font-semibold text-foreground">
                          canvas
                        </code>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyText("mcp", "canvas")}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md bg-muted/75 px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                      >
                        {copiedKey === "mcp" ? (
                          <>
                            <Check className="size-3 text-emerald-500" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="size-3" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            <div ref={projectMenuRef} className="relative">
              <HubButton
                onClick={() => {
                  setApiMenuOpen(false);
                  setProjectMenuOpen((v) => !v);
                }}
              >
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
        <ExcalidrawCanvasHost
          boardId={activeBoardId}
          theme={isDark ? "dark" : "light"}
          initialData={initialData}
          onAPI={handleExcalidrawAPI}
          onChange={handleSceneChange}
        />

        <WhiteboardComposerBar
          boardId={activeBoardId}
          pinned={barPinned}
          onTogglePinned={handleTogglePin}
          selectedModel={selectedModel}
          modelOptions={modelOptions}
          onModelChange={handleModelChange}
          agentRunning={agentRunning}
          runningModel={runningModel}
          agentError={agentError}
          lastRun={lastRun}
          runHistory={runHistory}
          onRunPrompt={runAgentPrompt}
          onStopAgent={handleStopAgent}
          onDismissStatus={() => {
            setAgentError(null);
            setLastRun(null);
          }}
          onClearHistory={handleClearHistory}
          onFitView={handleFitView}
        />
      </div>
    </SidebarInset>
  );
}
