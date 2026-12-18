import type { EnvironmentId } from "@t3tools/contracts";
import {
  ArrowUpIcon,
  ChevronDownIcon,
  Loader2Icon,
  LockIcon,
  Maximize2Icon,
  MessageSquareIcon,
  MicIcon,
  RotateCcwIcon,
  SparklesIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";
import {
  ComposerDictationLevel,
  ComposerSpeechControls,
  ComposerSpeechNotice,
} from "../chat/ComposerSpeechButton";
import { ComposerSurface } from "../chat/ComposerSurface";
import { registerReloadSnapshotParticipant } from "../../lib/reloadSnapshot";
import { VoiceInputSetup } from "../chat/VoiceInputSetup";
import { fmtMs } from "./hubApi";

export type WhiteboardModelOption = {
  id: string;
  label: string;
  speed?: string;
};

export type UsedThreadRef = {
  id: string;
  title: string;
};

export type AgentRunRecord = {
  id: string;
  prompt: string;
  reply: string;
  model: string;
  durationMs: number;
  opsApplied: string[] | number;
  elementsAdded: number;
  usedThreads: UsedThreadRef[];
  ok: boolean;
  at: number;
};

type WhiteboardPromptSnapshot = {
  prompt: string;
  chatOpen: boolean;
};

const liveWhiteboardPromptProviders = new Map<string, () => WhiteboardPromptSnapshot | undefined>();
const restoredWhiteboardPrompts = new Map<string, WhiteboardPromptSnapshot>();

registerReloadSnapshotParticipant<Readonly<Record<string, WhiteboardPromptSnapshot>>>(
  "whiteboard-prompt",
  {
    capture: () => {
      const snapshots: Record<string, WhiteboardPromptSnapshot> =
        Object.fromEntries(restoredWhiteboardPrompts);
      for (const [boardId, readSnapshot] of liveWhiteboardPromptProviders) {
        const snapshot = readSnapshot();
        if (snapshot) snapshots[boardId] = snapshot;
      }
      return Object.keys(snapshots).length > 0 ? snapshots : undefined;
    },
    restore: (snapshot) => {
      if (!snapshot || typeof snapshot !== "object") return;
      restoredWhiteboardPrompts.clear();
      for (const [boardId, value] of Object.entries(snapshot)) {
        if (
          value !== null &&
          typeof value === "object" &&
          typeof value.prompt === "string" &&
          typeof value.chatOpen === "boolean"
        ) {
          restoredWhiteboardPrompts.set(boardId, value);
        }
      }
    },
  },
);

const QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  {
    label: "Parking lot",
    prompt:
      "Make a parking lot with 16 spaces, 2 rows, a central driving aisle, entrance, and 2 EV spots",
  },
  {
    label: "System flow",
    prompt:
      "Draw a clean system architecture flow with Frontend, API Gateway, Worker, and Database",
  },
  {
    label: "Map active threads",
    prompt: "Search my active T3 threads and draw a clean visual map of what is currently running",
  },
];

function formatRunSummary(run: AgentRunRecord): string {
  const time = fmtMs(run.durationMs);
  if (!run.ok) return run.reply || "Draw failed";
  const opsCount = Array.isArray(run.opsApplied)
    ? run.opsApplied.length
    : Number(run.opsApplied) || 0;
  if (run.elementsAdded > 0) {
    return `Added ${run.elementsAdded} shape${run.elementsAdded === 1 ? "" : "s"} in ${time}`;
  }
  if (opsCount > 0) {
    return `Updated board in ${time}`;
  }
  return run.reply ? `${run.reply} (${time})` : `Done in ${time}`;
}

type SpeechBridgeState = {
  active: boolean;
  recording: boolean;
  busy: boolean;
  previewText: string | null;
  ownerKey: string;
  hasNativeLevel: boolean;
  submitAfterDictation: ((onComplete: (text: string) => void) => void) | null;
  cancel: () => void;
};

function NativeT3SpeechSlot({
  environmentId,
  ownerKey,
  disabled,
  readDraft,
  commitDraft,
  onBridgeChange,
}: {
  environmentId: EnvironmentId;
  ownerKey: string;
  disabled: boolean;
  readDraft: () => { text: string; selection: { start: number; end: number } };
  commitDraft: (text: string, selection: { start: number; end: number }) => void;
  onBridgeChange: (bridge: SpeechBridgeState) => void;
}) {
  const speechInput = useEnvironmentSpeechInput({
    environmentId,
    ownerKey,
    disabled,
    offerSetup: true,
    inlineSetup: true,
    readsActivity: true,
    readsLevel: false,
    label: "Whiteboard",
    readDraft,
    commitDraft,
  });

  const phase = speechInput.state.phase;
  const active = phase !== "idle" && phase !== "error";
  const recording = phase === "recording";
  const busy = phase === "preparing" || phase === "transcribing" || phase === "post-processing";
  const previewText = speechInput.preview
    ? `${speechInput.preview.committed}${speechInput.preview.tentative}`.trim() || null
    : null;

  const submitRef = useRef(speechInput.submitAfterDictation);
  const cancelRef = useRef(speechInput.cancel);
  submitRef.current = speechInput.submitAfterDictation;
  cancelRef.current = speechInput.cancel;

  useEffect(() => {
    onBridgeChange({
      active,
      recording,
      busy,
      previewText,
      ownerKey,
      hasNativeLevel: true,
      submitAfterDictation: (cb) => submitRef.current(cb),
      cancel: () => cancelRef.current(),
    });
  }, [active, recording, busy, previewText, ownerKey, onBridgeChange]);

  return (
    <div className="relative flex items-center">
      <ComposerSpeechNotice
        state={speechInput.state}
        download={speechInput.download ?? null}
        disabled={disabled}
        onStart={() => void speechInput.start()}
        onCancel={speechInput.cancel}
        onCancelDownload={() => void speechInput.setup.cancelDownload()}
        onSkipPostProcessing={speechInput.skipPostProcessing}
      />
      <ComposerSpeechControls
        state={speechInput.state}
        rawAudio={speechInput.rawAudio}
        disabled={disabled || !speechInput.available}
        floatingStatus
        download={speechInput.download}
        onStart={() => void speechInput.start()}
        onStop={() => void speechInput.stop()}
        onCancel={speechInput.cancel}
        onSkipPostProcessing={speechInput.skipPostProcessing}
        onPrewarm={speechInput.prewarm}
      />
      <VoiceInputSetup
        environmentId={speechInput.transcriptionEnvironmentId}
        open={speechInput.setup.open}
        step={speechInput.setup.step}
        status={speechInput.status}
        model={speechInput.setup.model}
        language={speechInput.setup.language}
        downloading={speechInput.setup.downloading}
        error={speechInput.setup.error}
        onOpenChange={speechInput.setup.setOpen}
        onRetryCatalog={speechInput.setup.retryCatalog}
        onDownload={() => void speechInput.setup.download()}
        onCancelDownload={() => void speechInput.setup.cancelDownload()}
        onStartRecording={() => void speechInput.setup.startRecording()}
      />
    </div>
  );
}

type BrowserSpeechRecognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult:
    | ((ev: {
        resultIndex: number;
        results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
      }) => void)
    | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

function getBrowserSpeechCtor(): (new () => BrowserSpeechRecognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => BrowserSpeechRecognition;
    webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function BrowserFallbackSpeechSlot({
  disabled,
  readDraft,
  commitDraft,
  onBridgeChange,
}: {
  disabled: boolean;
  readDraft: () => { text: string; selection: { start: number; end: number } };
  commitDraft: (text: string, selection: { start: number; end: number }) => void;
  onBridgeChange: (bridge: SpeechBridgeState) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const recRef = useRef<BrowserSpeechRecognition | null>(null);
  const transcriptRef = useRef("");
  const submitOnEndRef = useRef<((text: string) => void) | null>(null);
  const cancelledRef = useRef(false);
  const baseDraftRef = useRef("");

  const stopAndCommit = useCallback((onSubmit?: (text: string) => void) => {
    if (onSubmit) submitOnEndRef.current = onSubmit;
    const rec = recRef.current;
    if (rec) {
      try {
        rec.stop();
      } catch {
        // ignore
      }
    } else if (onSubmit) {
      const merged = [baseDraftRef.current, transcriptRef.current].filter(Boolean).join(" ").trim();
      submitOnEndRef.current = null;
      if (merged) onSubmit(merged);
    }
  }, []);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    submitOnEndRef.current = null;
    try {
      recRef.current?.abort();
    } catch {
      // ignore
    }
    recRef.current = null;
    transcriptRef.current = "";
    setRecording(false);
    setPreviewText(null);
  }, []);

  const toggle = useCallback(() => {
    if (disabled) return;
    if (recording) {
      stopAndCommit();
      return;
    }
    const Ctor = getBrowserSpeechCtor();
    if (!Ctor) {
      setErrorMsg("Voice input requires T3 Desktop or a Chromium browser.");
      return;
    }
    setErrorMsg(null);
    cancelledRef.current = false;
    submitOnEndRef.current = null;
    transcriptRef.current = "";
    baseDraftRef.current = readDraft().text.trim();

    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";
    rec.onresult = (ev) => {
      let finalChunk = "";
      let interimChunk = "";
      for (let i = 0; i < ev.results.length; i++) {
        const res = ev.results[i];
        if (!res) continue;
        const piece = res[0]?.transcript ?? "";
        if (res.isFinal) finalChunk += piece;
        else interimChunk += piece;
      }
      const combined = `${finalChunk}${interimChunk}`.trim();
      transcriptRef.current = combined;
      setPreviewText(combined || null);
    };
    rec.onerror = (ev) => {
      if (ev.error && ev.error !== "aborted" && ev.error !== "no-speech") {
        setErrorMsg(`Voice error: ${ev.error}`);
      }
    };
    rec.onend = () => {
      recRef.current = null;
      setRecording(false);
      setPreviewText(null);
      if (cancelledRef.current) return;
      const spoken = transcriptRef.current.trim();
      const merged = [baseDraftRef.current, spoken].filter(Boolean).join(" ").trim();
      if (merged) {
        commitDraft(merged, { start: merged.length, end: merged.length });
      }
      const pendingSubmit = submitOnEndRef.current;
      submitOnEndRef.current = null;
      if (pendingSubmit && merged) {
        pendingSubmit(merged);
      }
    };
    recRef.current = rec;
    try {
      rec.start();
      setRecording(true);
    } catch {
      recRef.current = null;
      setErrorMsg("Could not start microphone.");
    }
  }, [disabled, recording, readDraft, commitDraft, stopAndCommit]);

  useEffect(() => {
    onBridgeChange({
      active: recording,
      recording,
      busy: false,
      previewText,
      ownerKey: "whiteboard:browser",
      hasNativeLevel: false,
      submitAfterDictation: (cb) => stopAndCommit(cb),
      cancel,
    });
  }, [recording, previewText, onBridgeChange, stopAndCommit, cancel]);

  useEffect(() => {
    return () => {
      try {
        recRef.current?.abort();
      } catch {
        // ignore
      }
    };
  }, []);

  return (
    <div className="relative flex items-center">
      {errorMsg ? (
        <span className="mr-1.5 max-w-44 truncate text-[11px] text-destructive" title={errorMsg}>
          {errorMsg}
        </span>
      ) : null}
      <button
        type="button"
        onClick={toggle}
        disabled={disabled}
        aria-label={recording ? "Stop voice input" : "Start voice input"}
        title={
          recording ? "Stop dictating (or click send arrow to draw immediately)" : "Voice input"
        }
        className={`inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-colors disabled:pointer-events-none disabled:opacity-45 ${
          recording
            ? "bg-destructive/15 text-destructive ring-1 ring-destructive/40"
            : "text-muted-foreground hover:bg-muted/70 hover:text-foreground"
        }`}
      >
        <MicIcon className="size-4" />
      </button>
    </div>
  );
}

export function WhiteboardComposerBar({
  boardId,
  pinned,
  onTogglePinned,
  selectedModel,
  modelOptions,
  onModelChange,
  agentRunning,
  runningModel,
  agentError,
  lastRun,
  runHistory,
  onRunPrompt,
  onStopAgent,
  onDismissStatus,
  onClearHistory,
  onFitView,
}: {
  boardId: string;
  pinned: boolean;
  onTogglePinned: () => void;
  selectedModel: string;
  modelOptions: WhiteboardModelOption[];
  onModelChange: (modelId: string) => void;
  agentRunning: boolean;
  runningModel: string;
  agentError: string | null;
  lastRun: AgentRunRecord | null;
  runHistory: AgentRunRecord[];
  onRunPrompt: (text: string) => Promise<boolean>;
  onStopAgent: () => void;
  onDismissStatus: () => void;
  onClearHistory: () => void;
  onFitView: () => void;
}) {
  const primaryEnvId = usePrimaryEnvironmentId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  // Prompt lives locally inside the composer so typing/dictation NEVER re-renders Excalidraw!
  const [prompt, setPrompt] = useState(() => restoredWhiteboardPrompts.get(boardId)?.prompt ?? "");
  const promptRef = useRef(prompt);
  promptRef.current = prompt;

  const [chatOpen, setChatOpen] = useState(
    () => restoredWhiteboardPrompts.get(boardId)?.chatOpen ?? false,
  );
  const [shownBoardId, setShownBoardId] = useState(boardId);
  if (shownBoardId !== boardId) {
    setShownBoardId(boardId);
    setPrompt("");
    setChatOpen(false);
  }
  const [speech, setSpeech] = useState<SpeechBridgeState>({
    active: false,
    recording: false,
    busy: false,
    previewText: null,
    ownerKey: `whiteboard:${boardId}`,
    hasNativeLevel: false,
    submitAfterDictation: null,
    cancel: () => {},
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this bar's live prompt/chat state to the reload-snapshot provider registry while mounted
  useEffect(() => {
    liveWhiteboardPromptProviders.set(boardId, () => ({
      prompt: promptRef.current,
      chatOpen,
    }));
    return () => {
      liveWhiteboardPromptProviders.delete(boardId);
    };
  }, [boardId, chatOpen]);

  // Auto-scroll hidden conversation drawer to latest turn when opened or updated
  useEffect(() => {
    if (!chatOpen) return;
    const el = chatScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chatOpen, runHistory.length, agentRunning]);

  // Auto-grow multiline textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(132, Math.max(40, el.scrollHeight))}px`;
  }, [prompt, pinned]);

  const readDraft = useCallback(() => {
    const el = textareaRef.current;
    const text = promptRef.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    return { text, selection: { start, end } };
  }, []);

  const commitDraft = useCallback((text: string, selection: { start: number; end: number }) => {
    setPrompt(text);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      try {
        el.setSelectionRange(selection.start, selection.end);
      } catch {
        // ignore
      }
    });
  }, []);

  const dispatchPrompt = useCallback(
    (rawText: string) => {
      const trimmed = rawText.trim();
      if (!trimmed) return;
      setPrompt("");
      void onRunPrompt(trimmed).then((ok) => {
        if (!ok) {
          // Restore prompt on error so user can retry without retyping
          setPrompt((cur) => (cur ? cur : trimmed));
        }
      });
    },
    [onRunPrompt],
  );

  const handleSubmit = useCallback(() => {
    if (agentRunning) {
      onStopAgent();
      return;
    }
    if (speech.active && speech.submitAfterDictation) {
      speech.submitAfterDictation((transcribed) => {
        const trimmed = transcribed.trim();
        if (trimmed) dispatchPrompt(trimmed);
      });
      return;
    }
    const trimmed = promptRef.current.trim();
    if (!trimmed) return;
    dispatchPrompt(trimmed);
  }, [agentRunning, onStopAgent, speech, dispatchPrompt]);

  const canSend = agentRunning || speech.active || prompt.trim().length > 0;
  const showStatusLine = !chatOpen && (agentRunning || Boolean(agentError) || Boolean(lastRun));
  const showQuickChips =
    runHistory.length === 0 && !agentRunning && !prompt.trim() && !speech.active;
  const ownerKey = `whiteboard:${boardId}`;

  if (!pinned) {
    return (
      <div
        onKeyDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute bottom-4 left-1/2 z-30 -translate-x-1/2"
      >
        <button
          type="button"
          onClick={() => {
            flushSync(() => onTogglePinned());
            textareaRef.current?.focus();
          }}
          className="inline-flex items-center gap-2 rounded-full border border-border bg-card/95 px-4 py-2 text-xs font-medium text-foreground shadow-lg backdrop-blur-md transition-colors hover:bg-muted"
        >
          <SparklesIcon className="size-3.5 text-[#f05a1f]" />
          <span>Draw with AI</span>
          {runHistory.length > 0 ? (
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10.5px] tabular-nums text-muted-foreground">
              {runHistory.length}
            </span>
          ) : null}
          {agentRunning ? <Loader2Icon className="size-3.5 animate-spin text-[#f05a1f]" /> : null}
        </button>
      </div>
    );
  }

  return (
    <div
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          if (speech.active) {
            e.preventDefault();
            speech.cancel();
          } else if (chatOpen) {
            e.preventDefault();
            setChatOpen(false);
          }
        }
      }}
      onPointerDown={(e) => e.stopPropagation()}
      className="pointer-events-none absolute inset-x-0 bottom-3.5 z-30 flex justify-center px-4"
    >
      {/* Anchored container: overlays sit absolute bottom-full so ComposerSurface NEVER shifts vertically */}
      <div className="pointer-events-auto relative w-full max-w-[680px]">
        {chatOpen ? (
          <div className="absolute inset-x-0 bottom-full mb-2 flex max-h-72 flex-col overflow-hidden rounded-2xl border border-border bg-card/96 shadow-xl backdrop-blur-md">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2">
              <div className="flex items-center gap-2">
                <MessageSquareIcon className="size-3.5 text-muted-foreground" />
                <span className="text-xs font-semibold text-foreground">
                  Board conversation ({runHistory.length})
                </span>
              </div>
              <div className="flex items-center gap-1">
                {runHistory.length > 0 ? (
                  <button
                    type="button"
                    onClick={onClearHistory}
                    title="Start a fresh conversation on this board (keeps shapes)"
                    className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <RotateCcwIcon className="size-3" />
                    <span>New chat</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="Hide conversation"
                  onClick={() => setChatOpen(false)}
                  className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            </div>

            <div ref={chatScrollRef} className="flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3">
              {runHistory.length === 0 ? (
                <p className="py-2 text-center text-xs text-muted-foreground">
                  Every prompt on this board stays in one continuous hidden thread.
                </p>
              ) : (
                runHistory.map((item) => {
                  const opsLabel = Array.isArray(item.opsApplied) ? item.opsApplied.join(", ") : "";
                  return (
                    <div key={item.id} className="space-y-1.5">
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            setPrompt(item.prompt);
                            requestAnimationFrame(() => textareaRef.current?.focus());
                          }}
                          title="Click to reuse prompt"
                          className="max-w-[84%] rounded-2xl rounded-br-sm bg-muted px-3 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-muted/80"
                        >
                          {item.prompt}
                        </button>
                      </div>
                      <div className="flex flex-col items-start gap-1">
                        <div className="max-w-[88%] rounded-2xl rounded-bl-sm border border-border/70 bg-background/80 px-3 py-1.5 text-xs text-foreground">
                          <p className="leading-snug">{item.reply || formatRunSummary(item)}</p>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] tabular-nums text-muted-foreground">
                            <span>{item.model}</span>
                            <span>·</span>
                            <span>{fmtMs(item.durationMs)}</span>
                            {item.elementsAdded > 0 ? (
                              <>
                                <span>·</span>
                                <span>+{item.elementsAdded} shapes</span>
                              </>
                            ) : null}
                            {opsLabel ? (
                              <>
                                <span>·</span>
                                <span className="font-mono">{opsLabel}</span>
                              </>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
              {agentRunning ? (
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2Icon className="size-3.5 animate-spin text-[#f05a1f]" />
                  <span>Updating board with {runningModel || selectedModel}…</span>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {showStatusLine ? (
          <div className="absolute inset-x-0 bottom-full mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/94 px-3 py-1.5 text-xs shadow-xs backdrop-blur-md">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {agentRunning ? (
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  <Loader2Icon className="size-3.5 animate-spin text-[#f05a1f]" />
                  <span className="truncate">Drawing with {runningModel || selectedModel}…</span>
                </span>
              ) : agentError ? (
                <span className="truncate font-medium text-destructive">{agentError}</span>
              ) : lastRun ? (
                <>
                  <span className="truncate text-muted-foreground">
                    {formatRunSummary(lastRun)}
                    {lastRun.reply ? ` · ${lastRun.reply}` : ""}
                  </span>
                  {lastRun.usedThreads.slice(0, 3).map((t) => (
                    <span
                      key={t.id}
                      title={t.title}
                      className="max-w-36 truncate rounded-md bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-foreground"
                    >
                      {t.title}
                    </span>
                  ))}
                </>
              ) : null}
            </div>
            {!agentRunning ? (
              <button
                type="button"
                aria-label="Dismiss status"
                onClick={onDismissStatus}
                className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            ) : null}
          </div>
        ) : null}

        <ComposerSurface.Shell className="max-w-none">
          <ComposerSurface.Host>
            <div className="relative z-10 flex flex-col">
              {/* Main prompt input area — mirrors T3 conversation composer */}
              <div className="px-3.5 pt-2.5 pb-1">
                {speech.active && !prompt.trim() && speech.hasNativeLevel ? (
                  <div className="flex min-h-[40px] flex-col justify-center gap-1">
                    {speech.previewText ? (
                      <p className="line-clamp-2 text-[14px] leading-relaxed text-foreground">
                        {speech.previewText}
                      </p>
                    ) : null}
                    <ComposerDictationLevel
                      ownerKey={ownerKey}
                      live={speech.recording}
                      size={speech.previewText ? "pill" : "row"}
                    />
                  </div>
                ) : (
                  <div className="flex flex-col gap-1">
                    {speech.active && speech.hasNativeLevel ? (
                      <div className="flex items-center gap-2">
                        <ComposerDictationLevel
                          ownerKey={ownerKey}
                          live={speech.recording}
                          size="pill"
                        />
                        {speech.previewText ? (
                          <span className="truncate text-xs text-muted-foreground">
                            {speech.previewText}
                          </span>
                        ) : null}
                      </div>
                    ) : speech.active && speech.previewText ? (
                      <div className="text-xs text-muted-foreground">
                        Listening: <span className="text-foreground">{speech.previewText}</span>
                      </div>
                    ) : null}
                    <textarea
                      ref={textareaRef}
                      rows={1}
                      enterKeyHint="enter"
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                      onKeyDown={(e) => {
                        const isTouchOrMobile =
                          typeof window !== "undefined" &&
                          (window.matchMedia("(pointer: coarse)").matches ||
                            window.innerWidth < 640);
                        if (
                          e.key === "Enter" &&
                          !e.shiftKey &&
                          (!isTouchOrMobile || e.metaKey || e.ctrlKey)
                        ) {
                          e.preventDefault();
                          handleSubmit();
                        }
                      }}
                      placeholder={
                        runHistory.length > 0
                          ? "Follow up on this board… e.g. add a guard booth or recolor P1"
                          : "Ask whiteboard to draw anything, or map a thread…"
                      }
                      disabled={agentRunning || speech.busy}
                      className="min-h-[40px] max-h-[132px] w-full resize-none bg-transparent text-base sm:text-[14px] leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:outline-none disabled:opacity-60"
                    />
                  </div>
                )}
              </div>

              {/* Footer control strip — fixed h-8 so zero vertical shift */}
              <div className="flex h-10 flex-nowrap items-center justify-between gap-2 px-2.5 pb-2">
                <div className="flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    title="Collapse prompt bar"
                    aria-label="Collapse prompt bar"
                    onClick={onTogglePinned}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
                  >
                    <LockIcon className="size-3.5" />
                  </button>

                  <button
                    type="button"
                    title="Board conversation (hidden thread)"
                    aria-label="Toggle board conversation"
                    onClick={() => setChatOpen((v) => !v)}
                    className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium transition-colors ${
                      chatOpen
                        ? "bg-muted text-foreground"
                        : "text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                    }`}
                  >
                    <MessageSquareIcon className="size-3.5" />
                    {runHistory.length > 0 ? (
                      <span className="tabular-nums">{runHistory.length}</span>
                    ) : null}
                  </button>

                  <button
                    type="button"
                    title="Fit board to view"
                    aria-label="Fit board to view"
                    onClick={onFitView}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
                  >
                    <Maximize2Icon className="size-3.5" />
                  </button>

                  {showQuickChips ? (
                    <div className="hidden items-center gap-1 sm:flex">
                      {QUICK_PROMPTS.map((chip) => (
                        <button
                          key={chip.label}
                          type="button"
                          onClick={() => dispatchPrompt(chip.prompt)}
                          className="rounded-full bg-muted/65 px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          {chip.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {/* Sticky Model Picker — subtle borderless T3 pill style */}
                  <div className="relative flex items-center">
                    <select
                      aria-label="Sticky whiteboard model"
                      value={selectedModel}
                      onChange={(e) => onModelChange(e.target.value)}
                      disabled={agentRunning}
                      className="h-8 max-w-52 cursor-pointer appearance-none truncate rounded-full bg-transparent pr-6 pl-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/65 hover:text-foreground focus:outline-none disabled:opacity-60"
                    >
                      {modelOptions.map((m) => (
                        <option
                          key={m.id}
                          value={m.id}
                          className="bg-popover text-popover-foreground"
                        >
                          {m.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDownIcon className="pointer-events-none absolute right-2 size-3 text-muted-foreground" />
                  </div>

                  {/* Native T3 Voice Transcription Mic */}
                  {primaryEnvId ? (
                    <NativeT3SpeechSlot
                      environmentId={primaryEnvId}
                      ownerKey={ownerKey}
                      disabled={agentRunning}
                      readDraft={readDraft}
                      commitDraft={commitDraft}
                      onBridgeChange={setSpeech}
                    />
                  ) : (
                    <BrowserFallbackSpeechSlot
                      disabled={agentRunning}
                      readDraft={readDraft}
                      commitDraft={commitDraft}
                      onBridgeChange={setSpeech}
                    />
                  )}

                  {/* Exact T3 Circular Send Arrow / Stop Button */}
                  {agentRunning ? (
                    <button
                      type="button"
                      aria-label="Stop drawing"
                      onClick={onStopAgent}
                      className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive text-white shadow-xs transition-opacity hover:opacity-90"
                    >
                      <SquareIcon className="size-3.5 fill-current" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-label={speech.active ? "Stop recording and draw" : "Draw on whiteboard"}
                      title={
                        speech.active
                          ? "Transcribe voice and draw immediately"
                          : "Draw on whiteboard (Enter)"
                      }
                      disabled={!canSend || speech.busy}
                      onClick={handleSubmit}
                      className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs transition-colors hover:bg-message-action-hover disabled:pointer-events-none disabled:opacity-45"
                    >
                      <ArrowUpIcon className="size-4 stroke-[2.25]" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </ComposerSurface.Host>
        </ComposerSurface.Shell>
      </div>
    </div>
  );
}
