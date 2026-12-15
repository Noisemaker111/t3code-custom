import { useCallback, useEffect, useRef, useState } from "react";
import { isElectron } from "../../env";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { hubGet, hubPut, type WhiteboardDoc } from "./hubApi";

type WbTool = "select" | "box" | "sticky" | "text" | "connect" | "draw";

export function WhiteboardPage() {
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const [boards, setBoards] = useState<Array<{ id: string; title: string }>>([]);
  const [board, setBoard] = useState<WhiteboardDoc | null>(null);
  const [tool, setTool] = useState<WbTool>("select");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);

  const persist = useCallback((next: WhiteboardDoc) => {
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      void hubPut(`/api/whiteboards/${encodeURIComponent(next.id)}`, next).catch(() => {});
    }, 300);
  }, []);

  const loadBoard = useCallback(async (id: string) => {
    const res = await hubGet<{ board: WhiteboardDoc }>(`/api/whiteboards/${encodeURIComponent(id)}`);
    setBoard(res.board);
    setSelectedId(null);
    setConnectFrom(null);
    setHistory([]);
  }, []);

  useEffect(() => {
    void hubGet<{ boards: Array<{ id: string; title: string }> }>("/api/whiteboards")
      .then((res) => {
        setBoards(res.boards);
        const first = res.boards[0]?.id ?? "main";
        return loadBoard(first);
      })
      .catch(() => {
        setBoard({
          id: "main",
          title: "Workspace board",
          updatedAt: new Date().toISOString(),
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes: [],
          edges: [],
          strokes: [],
        });
      });
  }, [loadBoard]);

  const mutate = (updater: (cur: WhiteboardDoc) => WhiteboardDoc, recordHistory = true) => {
    setBoard((cur) => {
      if (!cur) return cur;
      if (recordHistory) {
        setHistory((h) => [...h.slice(-24), JSON.stringify({ nodes: cur.nodes, edges: cur.edges, strokes: cur.strokes })]);
      }
      const next = updater(cur);
      persist(next);
      return next;
    });
  };

  const addNode = (
    kind: "box" | "sticky" | "text" | "project" | "thread",
    x: number,
    y: number,
    extra: { title?: string; body?: string; tone?: WhiteboardDoc["nodes"][number]["tone"] } = {},
  ) => {
    const id = `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const defs = {
      box: { w: 230, h: 112, title: "System box", body: "Click to edit", tone: "neutral" as const },
      sticky: { w: 210, h: 124, title: "Note", body: "Idea or next step", tone: "warning" as const },
      text: { w: 210, h: 52, title: "Section label", body: "", tone: "neutral" as const },
      project: { w: 235, h: 96, title: extra.title ?? "Project", body: extra.body ?? "", tone: "accent" as const },
      thread: { w: 250, h: 100, title: extra.title ?? "Thread", body: extra.body ?? "", tone: "success" as const },
    }[kind];
    mutate((cur) => ({
      ...cur,
      nodes: [
        ...cur.nodes,
        {
          id,
          kind,
          x: Math.round(x),
          y: Math.round(y),
          w: defs.w,
          h: defs.h,
          title: extra.title ?? defs.title,
          body: extra.body ?? defs.body,
          tone: extra.tone ?? defs.tone,
        },
      ],
    }));
    setSelectedId(id);
  };

  const toWorld = (clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    const vp = board?.viewport ?? { x: 0, y: 0, zoom: 1 };
    if (!rect) return { x: 80, y: 80 };
    return {
      x: (clientX - rect.left - vp.x) / vp.zoom,
      y: (clientY - rect.top - vp.y) / vp.zoom,
    };
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!board) return;
    const target = e.target as HTMLElement;
    if (target.closest("button, [contenteditable]")) return;
    const nodeEl = target.closest<HTMLElement>("[data-wb-node]");

    if (tool === "connect" && nodeEl) {
      const id = nodeEl.dataset.wbNode!;
      if (!connectFrom) {
        setConnectFrom(id);
      } else if (connectFrom !== id) {
        const fromId = connectFrom;
        mutate((cur) => ({
          ...cur,
          edges: [...cur.edges, { id: `e-${Date.now().toString(36)}`, from: fromId, to: id }],
        }));
        setConnectFrom(null);
      }
      return;
    }

    if ((tool === "box" || tool === "sticky" || tool === "text") && !nodeEl) {
      const pt = toWorld(e.clientX, e.clientY);
      addNode(tool, pt.x - 100, pt.y - 40);
      setTool("select");
      return;
    }

    if (tool === "draw") {
      const pt = toWorld(e.clientX, e.clientY);
      const strokeId = `s-${Date.now().toString(36)}`;
      mutate((cur) => ({
        ...cur,
        strokes: [...cur.strokes, { id: strokeId, color: "#d9480f", width: 2.5, points: [[pt.x, pt.y]] }],
      }));
      const onMove = (ev: PointerEvent) => {
        const p = toWorld(ev.clientX, ev.clientY);
        mutate(
          (cur) => ({
            ...cur,
            strokes: cur.strokes.map((s) =>
              s.id === strokeId ? { ...s, points: [...s.points, [p.x, p.y] as [number, number]] } : s,
            ),
          }),
          false,
        );
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      return;
    }

    if (nodeEl) {
      const id = nodeEl.dataset.wbNode!;
      const node = board.nodes.find((n) => n.id === id);
      if (!node) return;
      setSelectedId(id);
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = node.x;
      const origY = node.y;
      const zoom = board.viewport.zoom || 1;
      const onMove = (ev: PointerEvent) => {
        const nx = Math.round(origX + (ev.clientX - startX) / zoom);
        const ny = Math.round(origY + (ev.clientY - startY) / zoom);
        mutate(
          (cur) => ({
            ...cur,
            nodes: cur.nodes.map((n) => (n.id === id ? { ...n, x: nx, y: ny } : n)),
          }),
          false,
        );
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      return;
    }

    const startX = e.clientX;
    const startY = e.clientY;
    const ox = board.viewport.x;
    const oy = board.viewport.y;
    const onMove = (ev: PointerEvent) => {
      mutate(
        (cur) => ({
          ...cur,
          viewport: { ...cur.viewport, x: ox + (ev.clientX - startX), y: oy + (ev.clientY - startY) },
        }),
        false,
      );
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const vp = board?.viewport ?? { x: 0, y: 0, zoom: 1 };
  const nodeMap = new Map((board?.nodes ?? []).map((n) => [n.id, n]));

  return (
    <SidebarInset className="flex h-full min-h-0 flex-col bg-background">
      <WorkspacePageHeader electron={isElectron} className="justify-between border-b border-border">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-semibold text-foreground">Whiteboard</span>
          <span className="text-muted-foreground">/</span>
          <select
            value={board?.id ?? "main"}
            onChange={(e) => void loadBoard(e.target.value)}
            className="rounded-md border border-border bg-card px-2 py-0.5 text-xs text-foreground [-webkit-app-region:no-drag]"
          >
            {boards.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 [-webkit-app-region:no-drag]">
          {(["select", "box", "sticky", "text", "connect", "draw"] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => {
                setTool(t);
                setConnectFrom(null);
              }}
              className={`rounded-md border px-2 py-1 text-xs font-medium capitalize ${
                tool === t
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-border bg-card text-muted-foreground hover:text-foreground"
              }`}
            >
              {t}
            </button>
          ))}

          <select
            defaultValue=""
            onChange={(e) => {
              const id = e.target.value;
              const proj = projects.find((p) => p.id === id);
              if (proj) {
                addNode("project", (120 - vp.x) / vp.zoom + Math.random() * 50, (90 - vp.y) / vp.zoom + Math.random() * 40, {
                  title: proj.title,
                  body: proj.cwd,
                });
              }
              e.target.value = "";
            }}
            className="rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground"
          >
            <option value="">+ Project</option>
            {projects.slice(0, 20).map((p) => (
              <option key={`${p.environmentId}:${p.id}`} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>

          <select
            defaultValue=""
            onChange={(e) => {
              const id = e.target.value;
              const th = threads.find((t) => t.id === id);
              if (th) {
                addNode("thread", (160 - vp.x) / vp.zoom + Math.random() * 50, (130 - vp.y) / vp.zoom + Math.random() * 40, {
                  title: th.title,
                  body: `Thread · ${th.branch ?? "main"}`,
                });
              }
              e.target.value = "";
            }}
            className="rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground"
          >
            <option value="">+ Thread</option>
            {threads.slice(0, 20).map((t) => (
              <option key={`${t.environmentId}:${t.id}`} value={t.id}>
                {t.title.slice(0, 36)}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => {
              const snap = history[history.length - 1];
              if (!snap) return;
              setHistory((h) => h.slice(0, -1));
              const parsed = JSON.parse(snap) as Pick<WhiteboardDoc, "nodes" | "edges" | "strokes">;
              mutate((cur) => ({ ...cur, ...parsed }), false);
            }}
            className="rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground hover:bg-muted"
          >
            Undo
          </button>

          <button
            type="button"
            onClick={() => mutate((cur) => ({ ...cur, viewport: { x: 0, y: 0, zoom: 1 } }), false)}
            className="rounded-md border border-border bg-card px-2 py-1 text-xs tabular-nums text-foreground hover:bg-muted"
          >
            {Math.round(vp.zoom * 100)}%
          </button>
        </div>
      </WorkspacePageHeader>

      <div
        ref={stageRef}
        onPointerDown={handleStagePointerDown}
        onWheel={(e) => {
          if (!board) return;
          const factor = e.deltaY < 0 ? 1.07 : 0.93;
          const nextZoom = Math.min(2.2, Math.max(0.35, vp.zoom * factor));
          mutate((cur) => ({ ...cur, viewport: { ...cur.viewport, zoom: nextZoom } }), false);
        }}
        className="relative flex-1 overflow-hidden select-none bg-background"
        style={{
          backgroundImage: "radial-gradient(var(--border) 1px, transparent 1px)",
          backgroundSize: "22px 22px",
          cursor: tool === "draw" ? "crosshair" : tool === "select" ? "default" : "copy",
        }}
      >
        <div
          className="absolute inset-0 origin-top-left"
          style={{ transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})` }}
        >
          <svg className="pointer-events-none absolute inset-0 z-0 h-[3000px] w-[4000px] overflow-visible">
            <defs>
              <marker id="t3-wb-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--muted-foreground)" />
              </marker>
            </defs>
            {(board?.edges ?? []).map((ed) => {
              const a = nodeMap.get(ed.from);
              const b = nodeMap.get(ed.to);
              if (!a || !b) return null;
              const aRight = a.x + a.w;
              const bLeft = b.x;
              const horiz = bLeft > aRight + 10;
              const x1 = horiz ? aRight : a.x + a.w / 2;
              const y1 = a.y + a.h / 2;
              const x2 = horiz ? bLeft : b.x + b.w / 2;
              const y2 = b.y + b.h / 2;
              return (
                <g key={ed.id}>
                  <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--muted-foreground)" strokeWidth="1.8" markerEnd="url(#t3-wb-arrow)" />
                  {ed.label ? (
                    <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 8} textAnchor="middle" fontSize="11" fontWeight="500" fill="var(--muted-foreground)">
                      {ed.label}
                    </text>
                  ) : null}
                </g>
              );
            })}
            {(board?.strokes ?? []).map((st) => {
              if (st.points.length < 2) return null;
              const d = st.points.map((p, i) => `${i === 0 ? "M" : "L"} ${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
              return <path key={st.id} d={d} fill="none" stroke={st.color} strokeWidth={st.width} strokeLinecap="round" strokeLinejoin="round" />;
            })}
          </svg>

          {(board?.nodes ?? []).map((n) => {
            const toneCls =
              n.tone === "accent"
                ? "border-orange-500/60 bg-orange-500/10"
                : n.tone === "warning"
                  ? "border-amber-500/60 bg-amber-500/10"
                  : n.tone === "success"
                    ? "border-emerald-500/60 bg-emerald-500/10"
                    : "border-border bg-card";
            return (
              <div
                key={n.id}
                data-wb-node={n.id}
                style={{ left: n.x, top: n.y, width: n.w, minHeight: n.h }}
                className={`absolute z-10 flex cursor-grab flex-col gap-1.5 rounded-xl border p-3 shadow-xs ${toneCls} ${
                  selectedId === n.id || connectFrom === n.id ? "ring-2 ring-primary" : ""
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div
                    contentEditable
                    suppressContentEditableWarning
                    onBlur={(e) => {
                      const val = e.currentTarget.textContent ?? "";
                      mutate((cur) => ({
                        ...cur,
                        nodes: cur.nodes.map((x) => (x.id === n.id ? { ...x, title: val } : x)),
                      }));
                    }}
                    className="flex-1 text-xs font-semibold text-foreground outline-none"
                  >
                    {n.title}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      mutate((cur) => ({
                        ...cur,
                        nodes: cur.nodes.filter((x) => x.id !== n.id),
                        edges: cur.edges.filter((ed) => ed.from !== n.id && ed.to !== n.id),
                      }))
                    }
                    className="text-xs text-muted-foreground hover:text-destructive"
                    aria-label="Delete node"
                  >
                    ×
                  </button>
                </div>
                {n.kind !== "text" ? (
                  <div
                    contentEditable
                    suppressContentEditableWarning
                    onBlur={(e) => {
                      const val = e.currentTarget.textContent ?? "";
                      mutate((cur) => ({
                        ...cur,
                        nodes: cur.nodes.map((x) => (x.id === n.id ? { ...x, body: val } : x)),
                      }));
                    }}
                    className="flex-1 whitespace-pre-wrap text-xs text-muted-foreground outline-none"
                  >
                    {n.body}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </SidebarInset>
  );
}
