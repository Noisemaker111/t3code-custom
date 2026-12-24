import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon, CircleDotIcon, WrenchIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Textarea } from "../ui/textarea";
import { CATEGORY_LABELS, type EnvironmentPapercut } from "./papercuts.logic";

const LINK = "min-w-0 max-w-56 truncate underline underline-offset-2 hover:text-foreground";

export function PapercutCardView({
  papercut,
  threadTitle,
  selected,
  busy,
  canFix,
  onSelect,
  onFix,
  onStatus,
  onPrompt,
  onCreateIssue,
}: {
  readonly papercut: EnvironmentPapercut;
  readonly threadTitle: (environmentId: EnvironmentId, threadId: ThreadId) => string | undefined;
  readonly selected: boolean;
  readonly busy: boolean;
  readonly canFix: boolean;
  readonly onSelect: (selected: boolean) => void;
  readonly onFix: (fixPrompt: string) => void;
  readonly onStatus: (status: "open" | "fixed" | "dismissed") => void;
  readonly onPrompt: (fixPrompt: string) => void;
  readonly onCreateIssue: () => Promise<unknown>;
}) {
  const { card, environmentId } = papercut;
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [filing, setFiling] = useState(false);
  const prompt = draft ?? card.fixPrompt;
  const selectable = card.status === "open";
  return (
    <article
      data-papercut={card.id}
      className={cn(
        "flex flex-col gap-2 rounded-lg border border-border bg-card p-3",
        selectable && "cursor-pointer hover:border-foreground/30",
        selected && selectable && "border-primary ring-1 ring-primary",
      )}
      // The card itself toggles selection; its controls keep their own clicks.
      onClick={(event) => {
        if (!selectable) return;
        if ((event.target as HTMLElement).closest("a,button,textarea,input,[role=checkbox]"))
          return;
        if (window.getSelection()?.toString()) return;
        onSelect(!selected);
      }}
    >
      <header className="flex items-start gap-2">
        {selectable ? (
          <Checkbox
            checked={selected}
            onCheckedChange={(value) => onSelect(value === true)}
            aria-label={`Select ${card.title}`}
          />
        ) : null}
        <h3 className="min-w-0 flex-1 text-sm font-semibold">{card.title}</h3>
        <Badge variant={card.category === "papercut" ? "outline" : "secondary"}>
          {CATEGORY_LABELS[card.category]}
        </Badge>
        <Badge variant="outline">{card.repoName}</Badge>
        {card.occurrences > 1 ? <Badge variant="secondary">×{card.occurrences}</Badge> : null}
        <span className="shrink-0 text-2xs text-muted-foreground">
          {formatRelativeTimeLabel(card.updatedAt)}
        </span>
      </header>
      <dl className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
        <dt className="text-muted-foreground">How</dt>
        <dd className="font-mono whitespace-pre-wrap break-words">{card.whatHappened}</dd>
        <dt className="text-muted-foreground">Fix</dt>
        <dd className="break-words">{card.whyItHappened}</dd>
        {card.target ? (
          <>
            <dt className="text-muted-foreground">
              {card.category === "stale_doc" ? "Doc" : "In"}
            </dt>
            <dd className="font-mono break-words">{card.target}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">Seen</dt>
        <dd className="flex min-w-0 flex-wrap gap-x-2 text-muted-foreground">
          {card.sourceThreadIds
            .slice(-3)
            .toReversed()
            .map((threadId) => (
              <Link
                key={threadId}
                className={LINK}
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId }}
              >
                {threadTitle(environmentId, threadId) ?? "source thread"}
              </Link>
            ))}
        </dd>
      </dl>
      <button
        type="button"
        className="flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRightIcon className={cn("size-3", expanded && "rotate-90")} />
        Fix prompt
      </button>
      {expanded ? (
        <Textarea
          aria-label="Fix prompt"
          rows={6}
          value={prompt}
          disabled={card.status === "fixing"}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            if (draft !== null && draft !== card.fixPrompt) onPrompt(draft);
          }}
        />
      ) : null}
      <footer className="flex flex-wrap items-center gap-2">
        {card.status === "open" ? (
          <>
            <Button size="xs" disabled={busy || !canFix} onClick={() => onFix(prompt)}>
              <WrenchIcon />
              Fix &amp; Update
            </Button>
            {card.issueUrl === null ? (
              <Button
                size="xs"
                variant="outline"
                disabled={filing}
                onClick={() => {
                  setFiling(true);
                  void onCreateIssue().finally(() => setFiling(false));
                }}
              >
                <CircleDotIcon />
                Create Issue
              </Button>
            ) : null}
            <Button size="xs" variant="ghost" onClick={() => onStatus("dismissed")}>
              Dismiss
            </Button>
          </>
        ) : null}
        {card.issueUrl !== null ? (
          <a className={cn(LINK, "text-xs")} href={card.issueUrl} target="_blank" rel="noreferrer">
            Open the issue
          </a>
        ) : null}
        {card.fixThreadId !== null ? (
          <span className="flex min-w-0 text-xs">
            {card.fixEnvironmentId === null ? (
              <Link
                className={LINK}
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId: card.fixThreadId }}
              >
                Open the fix thread
              </Link>
            ) : (
              <Link
                className={LINK}
                to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
                params={{
                  viaEnvironmentId: environmentId,
                  linkedEnvironmentId: card.fixEnvironmentId,
                  linkedThreadId: card.fixThreadId,
                }}
              >
                Open the fix thread
              </Link>
            )}
          </span>
        ) : null}
        {card.status === "fixing" ? (
          <>
            <Button size="xs" variant="outline" onClick={() => onStatus("fixed")}>
              Mark fixed
            </Button>
            <Button size="xs" variant="ghost" onClick={() => onStatus("open")}>
              Reopen
            </Button>
          </>
        ) : null}
        {card.status === "fixed" || card.status === "dismissed" ? (
          <Button size="xs" variant="ghost" onClick={() => onStatus("open")}>
            Reopen
          </Button>
        ) : null}
      </footer>
    </article>
  );
}
