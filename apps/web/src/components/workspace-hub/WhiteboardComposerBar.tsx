import type { EnvironmentId } from "@t3tools/contracts";
import {
  ArrowUpIcon,
  ChevronDownIcon,
  HistoryIcon,
  Loader2Icon,
  LockIcon,
  MicIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";
import {
  ComposerDictationLevel,
  ComposerSpeechControls,
  ComposerSpeechNotice,
} from "../chat/ComposerSpeechButton";
import { ComposerSurface } from "../chat/ComposerSurface";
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
  opsApplied: number;
  elementsAdded: number;
  usedThreads: UsedThreadRef[];
  ok: boolean;
  at: number;
};

const QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  {
    label: "Parking lot",
    prompt: "Make a parking lot with 16 spaces, 2 rows, a central driving aisle, entrance, and 2 EV spots",
  },
  {
    label: "System flow",
    prompt: "Draw a clean system architecture flow with Frontend, API Gateway, Worker, and Database",
  },
  {
    label: "Map active threads",
    prompt: "Search my active T3 threads and draw a clean visual map of what is currently running",
  },
];

function formatRunSummary(run: AgentRunRecord): string {
  const sec = (Math.max(100, run.durationMs) / 1000).toFixed(1);
  if (!run.ok) return run.reply || "Draw failed";
  if (run.elementsAdded > 0) {
    return `Added ${run.elementsAdded} shape${run.elementsAdded === 1 ? "" : "s"} in ${sec}s · ${run.reply}`;
  }
  return `${run.reply} (${sec}s)`;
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

  useEffect(() => {
    onBridgeChange({
      active,
      recording,
      busy,
      previewText,
      ownerKey,
      hasNativeLevel: true,
      submitAfterDictation: (cb) => {
        speechInput.submitAfterDictation(cb);
      },
      cancel: speechInput.cancel,
    });
  }, [active, recording, busy, previewText, ownerKey, speechInput.submitAfterDictation, speechInput.cancel, onBridgeChange]);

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
  onresult: ((event: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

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
  const recRef = useRef<BrowserSpeechRecognition | null>(null);
  const pendingSubmitRef = useRef<((text: string) => void) | null>(null);
  const baseTextRef = useRef<string>("");
  const latestTranscriptRef = useRef<string>("");

  const stopRecording = useCallback(() => {
    recRef.current?.stop();
  }, []);

  const cancelRecording = useCallback(() => {
    pendingSubmitRef.current = null;
    recRef.current?.abort();
    recRef.current = null;
    setRecording(false);
    setPreviewText(null);
  }, []);

  const startRecording = useCallback(() => {
    const win = window as unknown as {
      SpeechRecognition?: new () => BrowserSpeechRecognition;
      webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
    };
    const Ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!Ctor) return;

    const draft = readDraft();
    baseTextRef.current = draft.text.trim();
    latestTranscriptRef.current = "";

    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";
    rec.onresult = (event) => {
      let combined = "";
      for (let i = 0; i < event.results.length; i++) {
        combined += event.results[i]?.[0]?.transcript ?? "";
      }
      const cleaned = combined.trim();
      latestTranscriptRef.current = cleaned;
      setPreviewText(cleaned || null);
    };
    rec.onerror = () => {
      setRecording(false);
      setPreviewText(null);
    };
    rec.onend = () => {
      setRecording(false);
      setPreviewText(null);
      recRef.current = null;
      const spoken = latestTranscriptRef.current.trim();
      const merged = [baseTextRef.current, spoken].filter(Boolean).join(" ").trim();
      if (merged) {
        commitDraft(merged, { start: merged.length, end: merged.length });
      }
      const cb = pendingSubmitRef.current;
      pendingSubmitRef.current = null;
      if (cb && merged) cb(merged);
    };
    recRef.current = rec;
    setRecording(true);
    rec.start();
  }, [readDraft, commitDraft]);

  useEffect(() => {
    return () => {
      recRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    onBridgeChange({
      active: recording,
      recording,
      busy: false,
      previewText,
      ownerKey: "whiteboard:browser",
      hasNativeLevel: false,
      submitAfterDictation: (cb) => {
        pendingSubmitRef.current = cb;
        stopRecording();
      },
      cancel: cancelRecording,
    });
  }, [recording, previewText, stopRecording, cancelRecording, onBridgeChange]);

  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={recording ? "Stop voice input" : "Start voice input"}
      title={recording ? "Stop voice input (or click Send to transcribe & draw)" : "Voice input"}
      onClick={() => {
        if (recording) stopRecording();
        else startRecording();
      }}
      className={`inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-50 ${
        recording
          ? "bg-destructive/15 text-destructive hover:bg-destructive/20"
          : "text-muted-foreground hover:bg-muted/70 hover:text-foreground"
      }`}
    >
      {recording ? <SquareIcon className="size-3.5 fill-current" /> : <MicIcon className="size-4" />}
    </button>
  );
}

export function WhiteboardComposerBar({
  boardId,
  pinned,
  onTogglePinned,
  prompt,
  onPromptChange,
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
}: {
  boardId: string;
  pinned: boolean;
  onTogglePinned: () => void;
  prompt: string;
  onPromptChange: (next: string) => void;
  selectedModel: string;
  modelOptions: WhiteboardModelOption[];
  onModelChange: (modelId: string) => void;
  agentRunning: boolean;
  runningModel: string;
  agentError: string | null;
  lastRun: AgentRunRecord | null;
  runHistory: AgentRunRecord[];
  onRunPrompt: (text: string) => void;
  onStopAgent: () => void;
  onDismissStatus: () => void;
  onClearHistory: () => void;
}) {
  const primaryEnvId = usePrimaryEnvironmentId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const promptRef = useRef(prompt);
  promptRef.current = prompt;

  const [historyOpen, setHistoryOpen] = useState(false);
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

  // Auto-grow multiline textarea just like T3's conversation composer
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(140, Math.max(44, el.scrollHeight))}px`;
  }, [prompt, pinned]);

  const readDraft = useCallback(() => {
    const el = textareaRef.current;
    const text = promptRef.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    return { text, selection: { start, end } };
  }, []);

  const commitDraft = useCallback(
    (text: string, selection: { start: number; end: number }) => {
      onPromptChange(text);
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
    },
    [onPromptChange],
  );

  const handleSubmit = useCallback(() => {
    if (agentRunning) {
      onStopAgent();
      return;
    }
    if (speech.active && speech.submitAfterDictation) {
      speech.submitAfterDictation((transcribed) => {
        const trimmed = transcribed.trim();
        if (trimmed) onRunPrompt(trimmed);
      });
      return;
    }
    const trimmed = promptRef.current.trim();
    if (!trimmed) return;
    onRunPrompt(trimmed);
  }, [agentRunning, onStopAgent, speech, onRunPrompt]);

  const canSend = agentRunning || speech.active || prompt.trim().length > 0;
  const showStatusLine = agentRunning || Boolean(agentError) || Boolean(lastRun);
  const showQuickChips = !showStatusLine && !prompt.trim() && !speech.active;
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
            onTogglePinned();
            requestAnimationFrame(() => textareaRef.current?.focus());
          }}
          className="inline-flex items-center gap-2 rounded-full border border-border bg-card/95 px-4 py-2 text-xs font-medium text-foreground shadow-lg backdrop-blur-md transition-colors hover:bg-muted"
        >
          <SparklesIcon className="size-3.5 text-[#f05a1f]" />
          <span>Draw with AI</span>
          {agentRunning ? <Loader2Icon className="size-3.5 animate-spin text-[#f05a1f]" /> : null}
        </button>
      </div>
    );
  }

  return (
    <div
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" && speech.active) {
          e.preventDefault();
          speech.cancel();
        }
      }}
      onPointerDown={(e) => e.stopPropagation()}
      className="pointer-events-none absolute inset-x-0 bottom-3.5 z-30 flex justify-center px-4"
    >
      <div className="pointer-events-auto w-full max-w-[680px]">
        {historyOpen ? (
          <div className="mb-2 rounded-2xl border border-border bg-card/95 p-3 shadow-lg backdrop-blur-md">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                Recent draws ({runHistory.length})
              </span>
              <div className="flex items-center gap-1">
                {runHistory.length > 0 ? (
                  <button
                    type="button"
                    onClick={onClearHistory}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                  >
                    <Trash2Icon className="size-3" />
                    <span>Clear</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="Close history"
                  onClick={() => setHistoryOpen(false)}
                  className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            </div>
            {runHistory.length === 0 ? (
              <p className="py-1 text-xs text-muted-foreground">No prompts on this board yet.</p>
            ) : (
              <div className="max-h-40 divide-y divide-border/60 overflow-y-auto">
                {[...runHistory].reverse().map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onPromptChange(item.prompt);
                      setHistoryOpen(false);
                      requestAnimationFrame(() => textareaRef.current?.focus());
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

        {showStatusLine ? (
          <div className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/92 px-3 py-1.5 text-xs shadow-xs backdrop-blur-md">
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
                  <span className="truncate text-muted-foreground">{formatRunSummary(lastRun)}</span>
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
              <div className="px-3.5 pt-3 pb-1.5">
                {speech.active && !prompt.trim() && speech.hasNativeLevel ? (
                  <div className="flex min-h-[44px] flex-col justify-center gap-1">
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
                  <div className="flex flex-col gap-1.5">
                    {speech.active && speech.hasNativeLevel ? (
                      <div className="flex items-center gap-2">
                        <ComposerDictationLevel ownerKey={ownerKey} live={speech.recording} size="pill" />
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
                      value={prompt}
                      onChange={(e) => onPromptChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          handleSubmit();
                        }
                      }}
                      placeholder="Ask whiteboard to draw anything, or map a thread…"
                      disabled={agentRunning || speech.busy}
                      className="min-h-[44px] max-h-[140px] w-full resize-none bg-transparent text-[14px] leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:outline-none disabled:opacity-60"
                    />
                  </div>
                )}
              </div>

              {/* Footer control strip — mirrors T3 conversation composer (left tools | right model + mic + send arrow) */}
              <div className="flex flex-nowrap items-center justify-between gap-2 px-2.5 pb-2.5">
                <div className="flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    title="Unpin / collapse whiteboard prompt bar"
                    aria-label="Collapse prompt bar"
                    onClick={onTogglePinned}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
                  >
                    <LockIcon className="size-3.5" />
                  </button>

                  {runHistory.length > 0 ? (
                    <button
                      type="button"
                      title="Recent draws on this board"
                      aria-label="Toggle prompt history"
                      onClick={() => setHistoryOpen((v) => !v)}
                      className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium transition-colors ${
                        historyOpen
                          ? "bg-muted text-foreground"
                          : "text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                      }`}
                    >
                      <HistoryIcon className="size-3.5" />
                      <span className="tabular-nums">{runHistory.length}</span>
                    </button>
                  ) : null}

                  {showQuickChips ? (
                    <div className="hidden items-center gap-1 sm:flex">
                      {QUICK_PROMPTS.map((chip) => (
                        <button
                          key={chip.label}
                          type="button"
                          onClick={() => onRunPrompt(chip.prompt)}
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
                      className="h-8 max-w-44 cursor-pointer appearance-none truncate rounded-full bg-transparent pr-6 pl-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/65 hover:text-foreground focus:outline-none disabled:opacity-60"
                    >
                      {modelOptions.map((m) => (
                        <option key={m.id} value={m.id} className="bg-popover text-popover-foreground">
                          {m.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDownIcon className="pointer-events-none absolute right-2 size-3 text-muted-foreground" />
                  </div>

                  {/* Native T3 Voice Transcription Mic (or browser speech fallback when standalone) */}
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
