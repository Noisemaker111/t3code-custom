import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import {
  ArrowUp,
  Check,
  Copy,
  History,
  Loader2,
  Lock,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { isElectron } from "../../env";
import { useProjects } from "../../state/entities";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  fmtMs,
  getHubApiBase,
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

type WhiteboardModelOption = {
  id: string;
  label: string;
  speed?: string;
};

type WhiteboardModelsResponse = {
  defaultModel: string;
  models: WhiteboardModelOption[];
};

type UsedThreadRef = {
  id: string;
  title: string;
};

type WhiteboardAgentResponse = {
  ok: boolean;
  error?: string;
  reply: string;
  model: string;
  durationMs: number;
  opsApplied: number;
  elementsAdded: number;
  usedThreads?: UsedThreadRef[];
  board?: WhiteboardDoc;
};

type AgentHistoryTurn = {
  role: "user" | "assistant";
  content: string;
};

type AgentRunRecord = {
  id: string;
  prompt: string;
  reply: string;
  model: string;
  durationMs: number;
  opsApplied: number;
  elementsAdded: number;
  usedThreads: UsedThreadRef[];
  ok: boolean;
  at: number;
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
const BAR_PINNED_LS_KEY = "t3hub:wb:bar-pinned";
const MODEL_LS_KEY = "t3hub:wb:model";
const HISTORY_LS_PREFIX = "t3hub:wb:history:";
const SAVE_DEBOUNCE_MS = 650;
const DEFAULT_MODEL_ID = "claude-haiku-5-5";

const FALLBACK_MODELS: WhiteboardModelOption[] = [
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", speed: "fast" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", speed: "balanced" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", speed: "deep" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
  { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
  { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
];

const QUICK_PROMPTS: Array<{ label: string; prompt: string }> = [
  { label: "Parking lot", prompt: "Draw a parking lot with 24 spaces and 2 driving aisles" },
  { label: "System flow", prompt: "Draw a clean system flow diagram for this workspace" },
  { label: "Map active threads", prompt: "Map my active threads onto this whiteboard" },
];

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

function formatRunSummary(run: AgentRunRecord): string {
  const time = fmtMs(run.durationMs);
  const action =
    run.elementsAdded > 0
      ? `Added ${run.elementsAdded} ${run.elementsAdded === 1 ? "shape" : "shapes"} in ${time}`
      : run.opsApplied > 0
        ? `Updated ${run.opsApplied} ${run.opsApplied === 1 ? "item" : "items"} in ${time}`
        : `Completed in ${time}`;
  const reply = run.reply.trim();
  return reply ? `${action} · ${reply}` : action;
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

function unwrapBoard(res: WhiteboardDoc | { board?: WhiteboardDoc } | null | undefined): WhiteboardDoc | null {
  if (!res || typeof res !== "object") return null;
  if ("board" in res && res.board && typeof res.board === "object") return res.board;
  return res as WhiteboardDoc;
}

function getInitialEnvelope(boardId: string): ExcalidrawEnvelope {
  const local = readLocalBoard(boardId);
  if (local) return local.envelope;
  const cachedDoc = unwrapBoard(
    hubPeek<WhiteboardDoc | { board?: WhiteboardDoc }>(`/api/whiteboards/${encodeURIComponent(boardId)}`),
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
  const [prompt, setPrompt] = useState<string>("");
  const [agentRunning, setAgentRunning] = useState<boolean>(false);
  const [runningModel, setRunningModel] = useState<string>("");
  const [agentError, setAgentError] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<AgentRunRecord | null>(null);
  const [runHistory, setRunHistory] = useState<AgentRunRecord[]>(() =>
    readBoardHistory(readLastBoardId()),
  );
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const promptInputRef = useRef<HTMLInputElement | null>(null);
  const agentAbortRef = useRef<AbortController | null>(null);
  const runHistoryRef = useRef<AgentRunRecord[]>(runHistory);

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
  const dirtyRef = useRef<boolean>(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dropOffsetRef = useRef<number>(0);

  const activeTitle = useMemo(() => {
    const hit = boards.find((b) => b.id === activeBoardId);
    return hit?.title || (activeBoardId === "main" ? "Workspace board" : activeBoardId);
  }, [boards, activeBoardId]);

  activeBoardIdRef.current = activeBoardId;
  activeTitleRef.current = activeTitle;
  runHistoryRef.current = runHistory;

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
  useEffect(() => {
    return () => {
      agentAbortRef.current?.abort();
      agentAbortRef.current = null;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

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
        const next = idx >= 0 ? prev.map((b, i) => (i === idx ? nextItem : b)) : [nextItem, ...prev];
        writeCachedBoardList(next);
        return next;
      });

      if (activeBoardIdRef.current !== boardId) return;

      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }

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
          api.updateScene({ elements: restored });
          if (
            nextCount > 0 &&
            ((opts?.scrollIfAdded && nextCount > prevCount) || opts?.forceScroll)
          ) {
            requestAnimationFrame(() => {
              apiRef.current?.scrollToContent(restored, {
                fitToViewport: false,
                animate: true,
              });
            });
          }
        }
      } else {
        lastSavedVersionRef.current = nextVersion;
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
    setHistoryOpen(false);
    setRunHistory(readBoardHistory(boardId));

    void hubGet<WhiteboardDoc | { board?: WhiteboardDoc }>(`/api/whiteboards/${encodeURIComponent(boardId)}`)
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

        const restored = restoreElements(doc.tldrawSnapshot.elements, null) as readonly OrderedExcalidrawElement[];
        const api = apiRef.current;
        if (api) {
          lastSavedVersionRef.current = getSceneVersion(restored);
          api.updateScene({ elements: restored });
          if (restored.length > 0) {
            requestAnimationFrame(() => {
              apiRef.current?.scrollToContent(restored, { fitToViewport: true, animate: false });
            });
          }
        } else {
          lastSavedVersionRef.current = getSceneVersion(restored);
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

  const handleModelChange = (nextModel: string) => {
    setSelectedModel(nextModel);
    writeStickyModel(nextModel);
  };

  const handleTogglePin = (pinned: boolean) => {
    setBarPinned(pinned);
    writeBarPinned(pinned);
    if (!pinned) {
      setHistoryOpen(false);
    } else {
      requestAnimationFrame(() => promptInputRef.current?.focus());
    }
  };

  const handleStopAgent = () => {
    agentAbortRef.current?.abort();
    agentAbortRef.current = null;
    setAgentRunning(false);
  };

  const runAgentPrompt = useCallback(
    async (rawPrompt: string) => {
      const trimmed = rawPrompt.trim();
      if (!trimmed || agentRunning) return;

      const boardId = activeBoardIdRef.current;
      const model = selectedModel || DEFAULT_MODEL_ID;

      // Flush pending manual edits so the agent operates on the latest board snapshot
      if (saveTimerRef.current && apiRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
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
      setHistoryOpen(false);

      const historyPayload: AgentHistoryTurn[] = runHistoryRef.current
        .slice(-4)
        .flatMap((entry) => [
          { role: "user" as const, content: entry.prompt },
          { role: "assistant" as const, content: entry.reply },
        ])
        .filter((turn) => turn.content.trim().length > 0);

      const startedAt = performance.now();
      try {
        const res = await fetch(
          `${getHubApiBase()}/api/whiteboards/${encodeURIComponent(boardId)}/agent`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              prompt: trimmed,
              model,
              ...(historyPayload.length > 0 ? { history: historyPayload } : {}),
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
          applyIncomingBoard(data.board, {
            scrollIfAdded: true,
            forceScroll: data.elementsAdded > 0,
          });
        }

        const record: AgentRunRecord = {
          id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          prompt: trimmed,
          reply: data.reply || "",
          model: data.model || model,
          durationMs: Number.isFinite(data.durationMs)
            ? data.durationMs
            : Math.round(performance.now() - startedAt),
          opsApplied: Number(data.opsApplied) || 0,
          elementsAdded: Number(data.elementsAdded) || 0,
          usedThreads: Array.isArray(data.usedThreads) ? data.usedThreads : [],
          ok: true,
          at: Date.now(),
        };

        const nextHistory = [...runHistoryRef.current, record].slice(-12);
        writeBoardHistory(boardId, nextHistory);

        if (activeBoardIdRef.current === boardId) {
          setRunHistory(nextHistory);
          setLastRun(record);
          setPrompt("");
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (activeBoardIdRef.current === boardId) {
          const message = err instanceof Error ? err.message : "Whiteboard agent failed";
          setAgentError(message);
        }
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

  const handleClearHistory = () => {
    setRunHistory([]);
    setLastRun(null);
    setHistoryOpen(false);
    writeBoardHistory(activeBoardId, []);
  };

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

  const showQuickChips = !agentRunning && !agentError && !lastRun && !prompt.trim();
  const showTopStrip = agentRunning || Boolean(agentError) || Boolean(lastRun) || showQuickChips;

  return (
    <SidebarInset className="flex h-dvh min-h-0 flex-col overflow-hidden bg-background text-foreground">
      <WorkspacePageHeader electron={isElectron} className="z-20 shrink-0 border-b border-border bg-background">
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
        <Excalidraw
          key={activeBoardId}
          excalidrawAPI={(api) => {
            apiRef.current = api;
            const pending = pendingRemoteRef.current;
            if (pending && pending.boardId === activeBoardIdRef.current) {
              pendingRemoteRef.current = null;
              lastSavedVersionRef.current = getSceneVersion(pending.elements);
              api.updateScene({ elements: pending.elements });
              if (pending.scroll && pending.elements.length > 0) {
                requestAnimationFrame(() => {
                  api.scrollToContent(pending.elements, { fitToViewport: true, animate: false });
                });
              }
            }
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

        {barPinned ? (
          <div
            onKeyDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute bottom-4 left-1/2 z-30 w-[min(640px,calc(100%-2rem))] -translate-x-1/2 rounded-xl border border-border bg-card/95 shadow-lg backdrop-blur-md lg:w-[min(640px,calc(100%-296px))]"
          >
            {historyOpen ? (
              <div className="border-b border-border/75 px-3 py-2">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-[11.5px] font-semibold text-foreground">
                    Recent prompts ({runHistory.length})
                  </span>
                  <div className="flex items-center gap-1">
                    {runHistory.length > 0 ? (
                      <button
                        type="button"
                        onClick={handleClearHistory}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                      >
                        <Trash2 className="size-3" />
                        <span>Clear</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      aria-label="Close history"
                      onClick={() => setHistoryOpen(false)}
                      className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                </div>
                {runHistory.length === 0 ? (
                  <p className="py-1 text-[11.5px] text-muted-foreground">
                    No prompts yet on this board.
                  </p>
                ) : (
                  <div className="max-h-40 divide-y divide-border/60 overflow-y-auto">
                    {[...runHistory].reverse().map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setPrompt(item.prompt);
                          setHistoryOpen(false);
                          requestAnimationFrame(() => promptInputRef.current?.focus());
                        }}
                        className="flex w-full flex-col gap-0.5 py-1.5 text-left transition-colors hover:bg-muted/50"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs font-medium text-foreground">
                            {item.prompt}
                          </span>
                          <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground">
                            {item.model} · {fmtMs(item.durationMs)}
                          </span>
                        </div>
                        <span className="truncate text-[11px] text-muted-foreground">
                          {formatRunSummary(item)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {showTopStrip ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5 text-[11.5px]">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  {agentRunning ? (
                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                      <Loader2 className="size-3.5 animate-spin text-[#d9480f]" />
                      <span className="truncate">Drawing with {runningModel || selectedModel}…</span>
                    </span>
                  ) : agentError ? (
                    <span className="truncate font-medium text-destructive">{agentError}</span>
                  ) : lastRun ? (
                    <>
                      <span className="truncate text-muted-foreground">
                        {formatRunSummary(lastRun)}
                      </span>
                      {lastRun.usedThreads.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1">
                          {lastRun.usedThreads.slice(0, 3).map((thread) => (
                            <span
                              key={thread.id}
                              title={thread.title}
                              className="max-w-36 truncate rounded bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-foreground"
                            >
                              {thread.title}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    QUICK_PROMPTS.map((chip) => (
                      <button
                        key={chip.label}
                        type="button"
                        onClick={() => void runAgentPrompt(chip.prompt)}
                        className="rounded-md bg-muted/75 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                      >
                        {chip.label}
                      </button>
                    ))
                  )}
                </div>

                {agentError || lastRun ? (
                  <button
                    type="button"
                    aria-label="Dismiss status"
                    onClick={() => {
                      setAgentError(null);
                      setLastRun(null);
                    }}
                    className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                ) : null}
              </div>
            ) : null}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (agentRunning) {
                  handleStopAgent();
                } else {
                  void runAgentPrompt(prompt);
                }
              }}
              className="flex items-center gap-1.5 px-2.5 py-2"
            >
              <select
                aria-label="Select whiteboard AI model"
                value={selectedModel}
                onChange={(e) => handleModelChange(e.target.value)}
                disabled={agentRunning}
                className="max-w-36 shrink-0 truncate rounded-md border border-border/80 bg-background/85 px-2 py-1 text-[11.5px] font-medium text-foreground focus:outline-none disabled:opacity-60"
              >
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>

              <input
                ref={promptInputRef}
                type="text"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Draw anything or map a thread… e.g. make a parking lot"
                disabled={agentRunning}
                className="min-w-0 flex-1 bg-transparent px-1.5 py-1 text-[12.5px] text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-60"
              />

              {runHistory.length > 0 ? (
                <button
                  type="button"
                  title="Recent prompts"
                  aria-label="Toggle prompt history"
                  onClick={() => setHistoryOpen((v) => !v)}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
                    historyOpen
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:bg-muted/75 hover:text-foreground"
                  }`}
                >
                  <History className="size-3.5" />
                  <span className="tabular-nums">{runHistory.length}</span>
                </button>
              ) : null}

              {agentRunning ? (
                <button
                  type="submit"
                  aria-label="Stop drawing"
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-destructive px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90"
                >
                  <Square className="size-3 fill-current" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!prompt.trim()}
                  aria-label="Send prompt"
                  className="inline-flex shrink-0 items-center justify-center rounded-md bg-[#d9480f] p-1.5 text-white transition-all hover:brightness-95 disabled:opacity-40"
                >
                  <ArrowUp className="size-3.5" />
                </button>
              )}

              <button
                type="button"
                title="Pinned — click to collapse"
                aria-label="Collapse prompt bar"
                onClick={() => handleTogglePin(false)}
                className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Lock className="size-3" />
                <span className="hidden sm:inline">Pinned</span>
              </button>
            </form>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => handleTogglePin(true)}
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute bottom-4 left-1/2 z-30 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-card/95 px-3.5 py-1.5 text-xs font-medium text-foreground shadow-lg backdrop-blur-md transition-colors hover:bg-muted"
          >
            <Sparkles className="size-3.5 text-[#d9480f]" />
            <span>Draw with AI</span>
          </button>
        )}
      </div>
    </SidebarInset>
  );
}
