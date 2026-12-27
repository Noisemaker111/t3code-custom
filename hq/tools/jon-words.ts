// Command: hq jon-words <sync|show|replay|link|path|check> — collects Jon's verbatim messages per ask into ~/.cache/hq/jon-words/ (local only).
// Keep every worker on the exact words Jon typed, in order, with the pictures Jon was reacting to and what Jon liked or turned down.
// Never writes into any git repo; stores everything locally under ~/.cache/hq/jon-words/ (override with HQ_JON_WORDS_DIR).
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hqRoot } from "./settings.ts";

export type Ask = { n: string; words: string; owner: string; status: string; proof: string };

/** The ask rows of ASKS.md's table (header and divider skipped). */
export function parseAsks(md: string): Ask[] {
  return md
    .split("\n")
    .filter((l) => /^\|\s*\d+\s*\|/.test(l))
    .map((l) => {
      // Split on pipes outside a markdown link, so a link holding "|" stays one cell. Only "[" and the "(" right after "]"
      // count, because quoted words can hold an unclosed "(".
      const cells: string[] = [];
      let depth = 0;
      let cur = "";
      let prev = "";
      for (const ch of l.trim().slice(1, -1)) {
        if (ch === "[" || (ch === "(" && prev === "]")) depth++;
        else if ((ch === "]" || ch === ")") && depth > 0) depth--;
        prev = ch;
        if (ch === "|" && depth === 0) {
          cells.push(cur.trim());
          cur = "";
        } else cur += ch;
      }
      cells.push(cur.trim());
      const [n = "", words = "", owner = "", status = "", proof = ""] = cells;
      return { n, words, owner, status, proof };
    });
}

export type ReactionKind = "liked" | "turned-down";

export type JonCitation = { quoted: string; comment: string };

export type JonEntry = {
  id: string;
  threadId: string;
  at: string;
  /** Raw text as stored in T3. */
  rawText: string;
  /** Verbatim text with t3-citation URLs decoded inline so quotes & comments are readable. */
  text: string;
  citations: JonCitation[];
  /** Pictures in the assistant reply Jon was reacting to (absolute paths or labels). */
  prevImages: { label: string; path: string }[];
  /** Files/images Jon attached directly to this message. */
  attachments: string[];
  /** Detected positive/negative reactions (verbatim snippets). */
  reactions: { kind: ReactionKind; snippet: string }[];
  /** Which asks this entry matched, and how. */
  matchedBy: Record<string, string[]>;
};

export type AskMeta = {
  n: string;
  status: string;
  ownerThreadIds: string[];
  quoteChunks: string[];
  related: string[];
  ask: Ask;
};

export type JonWordsIndex = {
  version: 1;
  cursor: string | null;
  /** threadId -> ask numbers mapped to that thread (learned from ASKS.md + launches/sends + manual links). */
  threads: Record<string, string[]>;
  /** ask -> messageIds manually linked to that ask. */
  manualLinks: Record<string, string[]>;
  /** ask -> related ask numbers (symmetric direct parent/child links). */
  related: Record<string, string[]>;
  /** messageId -> JonEntry (deduped, all Jon messages that matched at least one ask). */
  entries: Record<string, JonEntry>;
  /** ask -> sorted messageIds belonging to that ask. */
  byAsk: Record<string, string[]>;
};

export const ROOT = hqRoot();
export const jonWordsDir = () => process.env.HQ_JON_WORDS_DIR || path.join(os.homedir(), ".cache", "hq", "jon-words");
export const storeDbPath = () => process.env.HQ_T3_DB || path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite");
export const attachmentsDir = () => path.join(os.homedir(), ".t3", "userdata", "attachments");
export const askFilePath = (ask: string, dir = jonWordsDir()) => path.join(dir, `ask-${ask}.md`).replaceAll("\\", "/");
const indexFilePath = (dir = jonWordsDir()) => path.join(dir, "index.json");

export const emptyIndex = (): JonWordsIndex => ({
  version: 1,
  cursor: null,
  threads: {},
  manualLinks: {},
  related: {},
  entries: {},
  byAsk: {},
});

export function readIndex(dir = jonWordsDir()): JonWordsIndex {
  try {
    const raw = JSON.parse(readFileSync(indexFilePath(dir), "utf8")) as Partial<JonWordsIndex>;
    return {
      version: 1,
      cursor: raw.cursor ?? null,
      threads: raw.threads ?? {},
      manualLinks: raw.manualLinks ?? {},
      related: raw.related ?? {},
      entries: raw.entries ?? {},
      byAsk: raw.byAsk ?? {},
    };
  } catch {
    return emptyIndex();
  }
}

export function writeIndex(idx: JonWordsIndex, dir = jonWordsDir()): void {
  mkdirSync(dir, { recursive: true });
  const target = indexFilePath(dir);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(idx, null, 2));
  renameSync(tmp, target);
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\[od\]/g, "od")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Decode URL-encoded `t3-citation://` links into readable verbatim quote + Jon's comment. */
export function decodeCitations(rawText: string): { text: string; citations: JonCitation[] } {
  const citations: JonCitation[] = [];
  const text = rawText.replace(/\[([^\]]*)\]\((t3-citation:\/\/[^)\s]+)\)/g, (_m, _label, urlStr) => {
    try {
      const u = new URL(urlStr);
      const quoted = (u.searchParams.get("text") ?? "").trim();
      const comment = (u.searchParams.get("comment") ?? "").trim();
      if (quoted || comment) {
        citations.push({ quoted, comment });
        if (quoted && comment) return `\n> (quoting: "${quoted}")\n> Jon: "${comment}"\n`;
        if (comment) return `\n> Jon: "${comment}"\n`;
        return `\n> (quoting: "${quoted}")\n`;
      }
    } catch {
      // Leave malformed citation untouched.
    }
    return _m;
  });
  return { text: text.replace(/\n{3,}/g, "\n\n").trim(), citations };
}

/** Extract markdown image links `![label](path)` from an assistant message. */
export function extractImages(markdown: string): { label: string; path: string }[] {
  const imgs: { label: string; path: string }[] = [];
  const seen = new Set<string>();
  for (const m of markdown.matchAll(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const label = m[1].trim();
    const imgPath = m[2].trim().replace(/^file:\/\/\/?/, "").replaceAll("\\", "/");
    if (!seen.has(imgPath)) {
      seen.add(imgPath);
      imgs.push({ label, path: imgPath });
    }
  }
  return imgs;
}

/** Resolve attachment objects from T3 message payload to local disk paths when present. */
export function resolveAttachments(rawAttachments: string | null | undefined, attDir = attachmentsDir()): string[] {
  if (!rawAttachments || rawAttachments === "[]") return [];
  let parsed: { id?: string; name?: string; mimeType?: string }[] = [];
  try {
    const v = JSON.parse(rawAttachments);
    if (Array.isArray(v)) parsed = v;
  } catch {
    return [];
  }
  if (!parsed.length) return [];
  let files: string[] = [];
  try {
    if (existsSync(attDir)) files = readdirSync(attDir);
  } catch {}
  return parsed.map((a) => {
    if (a.id) {
      const hit = files.find((f) => f.startsWith(`${a.id}.`) || f.startsWith(`${a.id}-`));
      if (hit) return path.join(attDir, hit).replaceAll("\\", "/");
    }
    return a.name || a.id || "attachment";
  });
}

const LIKED_RE =
  /(?:^|\b)(?:i\s+(?:really\s+)?(?:like|love|prefer)|prefer\s+(?:[abc123]|look\s+[abc123]|layout\s+[abc123])|like\s+(?:[abc123]|look\s+[abc123]|layout\s+[abc123]|that|this|the\s+\w+)|pick(?:ed)?\s+(?:[abc123]|look\s+[abc123]|layout\s+[abc123]|"[^"]+")|looks?\s+(?:really\s+)?(?:good|great|nice|clean)|that(?:'s| is)\s+(?:good|great|awesome)|keep\s+(?:the|that|this)|yes\s+to\b|^\s*[abc123]\s*$)/i;
const QUICK_PICK_RE = /(?:^|-\s*)(?:[a-z][a-z0-9 ]{2,35}\s+)?(?:style|layout|look|direction|option|theme|mode)(?:\s*\([^)]{0,60}\))?\s*:\s*([^\n]{2,80})/i;
const NEGATED_LIKE_RE = /\b(?:don'?t|do not|didn'?t|never|not|hardly|barely|disliked?)\s+(?:really\s+)?(?:like|love|prefer)?\b/i;
const TURNED_DOWN_RE =
  /\b(?:what the fuck|wtf|terrible|horrified|dumb|ashamed|hate|don'?t like|do not like|didn'?t like|no one said|nobody asked|weird circle|instead of|stop\s+(?:doing|using|building|polishing|making)|ai generated|90%\s+of\s+what\s+we\s+had|wrong|ugly|nah\b|skip\b|cancel\b|never\b|not\s+(?:a|the|some)\s+(?:cartoon|weird|parchment))\b/i;

/** Extract concise verbatim clauses where Jon liked or turned something down. */
export function detectReactions(text: string, citations: JonCitation[]): { kind: ReactionKind; snippet: string }[] {
  const out: { kind: ReactionKind; snippet: string }[] = [];
  const seen = new Set<string>();
  const sources = [
    ...text
      .split(/\n+/)
      .filter((l) => !l.trim().startsWith("> (quoting:"))
      .map((l) => l.replace(/^>\s*Jon:\s*"?/, "").replace(/"$/, "").trim()),
    ...citations.map((c) => c.comment.trim()),
  ].filter(Boolean);

  for (const rawLine of sources) {
    // Split on sentence boundaries, keeping short clauses intact.
    const clauses = rawLine.length <= 220 ? [rawLine] : rawLine.split(/(?<=[.!?])\s+/);
    for (const c of clauses) {
      const s = c.trim();
      if (!s) continue;
      const key = norm(s);
      if (!key || seen.has(key)) continue;
      // Handle "i like 2 but the font, the cards..." -> record BOTH liked and turned-down cleanly!
      if (/\bi\s+like\b[^.\n]{1,60}\bbut\b/i.test(s)) {
        const idx = s.search(/\bbut\b/i);
        const left = s.slice(0, idx).trim();
        const right = s.slice(idx + 3).trim();
        if (left && !NEGATED_LIKE_RE.test(left)) {
          out.push({ kind: "liked", snippet: left.slice(0, 180) });
          seen.add(key);
        }
        if (right) out.push({ kind: "turned-down", snippet: right.slice(0, 180) });
        continue;
      }
      if (TURNED_DOWN_RE.test(s)) {
        out.push({ kind: "turned-down", snippet: s.slice(0, 200) });
        seen.add(key);
      } else if (QUICK_PICK_RE.test(s) && !NEGATED_LIKE_RE.test(s)) {
        out.push({ kind: "liked", snippet: s.slice(0, 180) });
        seen.add(key);
      } else if (LIKED_RE.test(s) && !NEGATED_LIKE_RE.test(s)) {
        out.push({ kind: "liked", snippet: s.slice(0, 180) });
        seen.add(key);
      }
    }
  }
  return out;
}

/** Extract normalized quote chunks (>= 12 chars) from Jon's leading quote(s) in an ASKS.md Words cell.
 * Stops before agent-written replay/proof notes so quoted examples inside summaries don't cross-pollute asks. */
function extractQuoteChunks(words: string): string[] {
  const head = words.split(/\s*(?:\.\s*(?:Built|Replay|Landed|Verified|Stage \d|Remaining|Proof:|Result:)|\bReplay\s+proved\b)/i)[0] ?? words;
  const chunks: string[] = [];
  const seen = new Set<string>();
  for (const m of head.matchAll(/"([^"]{10,})"/g)) {
    // Split on `...` or `/` ellipses so paraphrased elisions still match verbatim segments.
    for (const part of m[1].split(/\s*(?:\.{2,}|…)\s*/)) {
      const cleaned = norm(part);
      if (cleaned.length >= 12 && !seen.has(cleaned)) {
        seen.add(cleaned);
        chunks.push(cleaned);
      }
    }
  }
  return chunks;
}

/** Extract owner thread IDs from `t3-thread://v2/.../<threadId>` links in an ASKS.md Owner cell. */
function extractThreadIds(owner: string): string[] {
  const ids: string[] = [];
  for (const m of owner.matchAll(/t3-thread:\/\/v2\/[^/)\s]+\/([^)\s]+)/g)) {
    const id = decodeURIComponent(m[1]).trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Find direct parent/child ask links in ASKS.md (e.g., 114 "on Dino Books (ask 95)", 117 "on ask 113's three looks",
 * 121 "on ask 114's Dodo preview", 95 "Animations and sound are ask 114").
 * Casual mentions ("no domain bought (ask 101)") are NOT treated as the same design thread.
 */
export function parseAsksMeta(md: string): Map<string, AskMeta> {
  const asks = parseAsks(md);
  const valid = new Set(asks.map((a) => a.n));
  const meta = new Map<string, AskMeta>();

  for (const a of asks) {
    const rel = new Set<string>();
    const add = (k: string | undefined) => {
      if (k && k !== a.n && valid.has(k)) rel.add(k);
    };
    const w = a.words;
    // "on Dino Books (ask 95)", "on ask 113's three looks", "on ask 114's Dodo preview"
    for (const m of w.matchAll(/\bon\s+(?:[^.,;()]{0,40}\(\s*ask\s+(\d+)\s*\)|ask\s+(\d+)\b)/gi)) add(m[1] ?? m[2]);
    // "Animations and sound are ask 114", "redesign is ask 47", "replaces ask 81"
    for (const m of w.matchAll(/\b(?:are|is|replaces?|split from|follow-?up to)\s+ask\s+(\d+)\b/gi)) add(m[1]);
    // "Ask 114 keeps the effects", "Ask 106 adds it ...; this covers the rest"
    for (const m of w.matchAll(/\bask\s+(\d+)\s+(?:keeps?|covers?)\b/gi)) add(m[1]);
    // "first trial ... ask 113"
    if (/\b(?:redesigning|replaces?|keeps?)\b/i.test(w)) {
      for (const m of w.matchAll(/\basks?\s+(\d+)\b/gi)) {
        const idx = m.index ?? 0;
        const around = w.slice(Math.max(0, idx - 30), idx + 40);
        if (/on ask|ask \d+'s|redesign|keep|animation|dodo|three looks/i.test(around)) add(m[1]);
      }
    }
    meta.set(a.n, {
      n: a.n,
      status: a.status,
      ownerThreadIds: extractThreadIds(a.owner),
      quoteChunks: extractQuoteChunks(w),
      related: [...rel],
      ask: a,
    });
  }
  // Make direct links symmetric so both 113 and 117 know about each other, and 95 and 114 know about each other.
  for (const [n, m] of meta) {
    for (const r of m.related) {
      const other = meta.get(r);
      if (other && !other.related.includes(n)) other.related.push(n);
    }
  }
  return meta;
}

const REACTIVE_SHORT_RE =
  /^\s*(?:[abc123]|yes|no|nah|looks?\s+good|prefer\s+[abc123]|pick\s+[abc123])\b|\b(?:like\s+[abc123]|look\s+[abc123]|what the fuck|wtf|that(?:'s| is)\s+terrible|parchment|normal thing|weird circle|dodo|animation|rune|glyph|font|cards?|layout|game\s*server|90%|ai generated)\b/i;

/** Assign a Jon message to one or more ask numbers (pure, deterministic). */
export function matchMessageToAsks(
  entry: Pick<JonEntry, "id" | "threadId" | "rawText" | "text" | "citations" | "prevImages">,
  meta: Map<string, AskMeta>,
  idx: Pick<JonWordsIndex, "threads" | "manualLinks">,
  hqQuotesByAsk: Map<string, string[]> = new Map(),
): Record<string, string[]> {
  const matched: Record<string, string[]> = {};
  const add = (ask: string, why: string) => {
    if (!meta.has(ask)) return;
    (matched[ask] ??= []).includes(why) || matched[ask].push(why);
  };

  // 1. Manual links always win.
  for (const [ask, ids] of Object.entries(idx.manualLinks)) {
    if (ids.includes(entry.id)) add(ask, "manual");
  }

  // 2. Direct thread ownership (if Jon typed inside a worker thread or mapped thread).
  for (const [ask, m] of meta) {
    if (m.ownerThreadIds.includes(entry.threadId)) add(ask, "thread-owner");
  }
  for (const ask of idx.threads[entry.threadId] ?? []) add(ask, "thread-map");

  // 3. Explicit "ask <n>" mention in Jon's own words.
  const combinedText = [entry.text, ...entry.citations.map((c) => c.comment)].join("\n");
  for (const m of combinedText.matchAll(/\bask\s+(\d{1,4})\b/gi)) {
    if (meta.has(m[1])) add(m[1], "mentioned");
  }

  // 4. Verbatim quote match against ASKS.md Words column.
  const normMsg = norm(combinedText);
  const quoteMatched = new Set<string>();
  for (const [ask, m] of meta) {
    for (const chunk of m.quoteChunks) {
      if (normMsg.includes(chunk)) {
        add(ask, "asks-quote");
        quoteMatched.add(ask);
        break;
      }
    }
  }

  // 5. HQ send quote-back: HQ pasted part of Jon's message when briefing ask <n>.
  if (normMsg.length >= 12) {
    for (const [ask, sentChunks] of hqQuotesByAsk) {
      for (const q of sentChunks) {
        if (q.length >= 14 && normMsg.includes(q)) {
          add(ask, "hq-send-quote");
          quoteMatched.add(ask);
          break;
        }
      }
    }
  }

  // 6. Preceding assistant image paths (`_proof/ask<n>-...`).
  // Guard against stale images when Jon changed topic: require either a short reply (<= 80 chars) or visual/option wording.
  const imgAsks = new Set<string>();
  for (const img of entry.prevImages) {
    const m = img.path.match(/\/ask(\d+)-/i);
    if (m && meta.has(m[1])) imgAsks.add(m[1]);
  }
  const looksLikeImageReaction = combinedText.trim().length <= 80 || REACTIVE_SHORT_RE.test(combinedText);
  for (const ask of imgAsks) {
    const isRelatedToQuote = [...quoteMatched].some((q) => meta.get(q)?.related.includes(ask));
    const conflictsWithQuote = quoteMatched.size > 0 && !quoteMatched.has(ask) && !isRelatedToQuote;
    if (looksLikeImageReaction && !conflictsWithQuote) add(ask, "prev-image");
    else if (quoteMatched.has(ask)) add(ask, "prev-image");
  }

  // 7. Topic bridge for game servers <-> ask 113 / 117 and rune/dodo/mod studio <-> 95 / 114 / 121.
  // If Jon matched an ask that explicitly links to another, check whether the message also talks about that linked ask.
  // (Full related-ask cross-linking still happens when rendering `ask-<n>.md` and `<jon-words>` blocks.)
  if (/\bgame\s*servers?\b/i.test(combinedText) && (matched["117"] || imgAsks.has("117"))) add("113", "topic");
  if (/\b(?:rune|glyph)\b/i.test(combinedText) && (matched["114"] || matched["121"])) add("95", "topic");

  return matched;
}

/** Collect all thread IDs owned by HQ (so we know which messages are HQ's outbound sends). */
function hqThreadIds(db: import("bun:sqlite").Database, hqRoot: string): string[] {
  const projs = db.query("select project_id, workspace_root from projection_projects where deleted_at is null").all() as {
    project_id: string;
    workspace_root: string;
  }[];
  const normRoot = path.resolve(hqRoot).replaceAll("\\", "/").toLowerCase();
  const hqProjIds = projs.filter((p) => path.resolve(p.workspace_root).replaceAll("\\", "/").toLowerCase() === normRoot).map((p) => p.project_id);
  if (!hqProjIds.length) return [];
  const rows = db
    .query(`select thread_id from orchestration_v2_projection_threads where deleted_at is null and project_id in (${hqProjIds.map(() => "?").join(",")})`)
    .all(...hqProjIds) as { thread_id: string }[];
  return rows.map((r) => r.thread_id);
}

/** Extract quoted phrases HQ pasted into outbound briefs/sends (used to trace Jon's original message back to the ask). */
function collectHqQuotesByAsk(db: import("bun:sqlite").Database, hqRoot: string, meta: Map<string, AskMeta>, idx: JonWordsIndex): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const threadToAsks = new Map<string, string[]>();
  const mapThread = (tid: string, ask: string) => {
    const arr = threadToAsks.get(tid) ?? [];
    if (!arr.includes(ask)) arr.push(ask);
    threadToAsks.set(tid, arr);
  };
  for (const [ask, m] of meta) for (const tid of m.ownerThreadIds) mapThread(tid, ask);
  for (const [tid, asks] of Object.entries(idx.threads)) for (const ask of asks) mapThread(tid, ask);

  const workerIds = [...threadToAsks.keys()];
  if (!workerIds.length) return out;
  const hqSet = new Set(hqThreadIds(db, hqRoot));
  if (!hqSet.size) return out;

  const rows = db
    .query(
      `select thread_id, json_extract(payload_json, '$.senderThreadId') as sender, json_extract(payload_json, '$.text') as text
       from orchestration_v2_projection_messages
       where role = 'user' and json_extract(payload_json, '$.senderThreadId') is not null
         and thread_id in (${workerIds.map(() => "?").join(",")})`,
    )
    .all(...workerIds) as { thread_id: string; sender: string; text: string | null }[];

  for (const r of rows) {
    if (!hqSet.has(r.sender) || !r.text) continue;
    // Strip any previously injected <jon-words> block so we only extract HQ's own quotes.
    const clean = r.text.replace(/<jon-words[\s\S]*?<\/jon-words>/g, "").replace(/<PRIOR_THREAD_FINDINGS>[\s\S]*?<\/PRIOR_THREAD_FINDINGS>/g, "");
    const asks = threadToAsks.get(r.thread_id) ?? [];
    for (const m of clean.matchAll(/"([^"]{12,})"/g)) {
      for (const part of m[1].split(/\s*(?:\.{2,}|…)\s*/)) {
        const q = norm(part);
        if (q.length < 14) continue;
        for (const ask of asks) {
          const arr = out.get(ask) ?? [];
          if (!arr.includes(q)) arr.push(q);
          out.set(ask, arr);
        }
      }
    }
  }
  return out;
}

/** Rebuild `idx.byAsk` from `idx.entries` in chronological order. */
export function rebuildByAsk(idx: JonWordsIndex): void {
  const byAsk: Record<string, string[]> = {};
  const entries = Object.values(idx.entries).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  for (const e of entries) {
    for (const ask of Object.keys(e.matchedBy)) {
      (byAsk[ask] ??= []).push(e.id);
    }
  }
  idx.byAsk = byAsk;
}

/** Format a compact timestamp like `2026-12-22 05:06Z`. */
const shortTs = (iso: string) => {
  const m = iso.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}Z` : iso;
};

/** Gather entries for `ask` (optionally including directly related asks), chronologically sorted & deduped. */
export function entriesForAsk(
  idx: JonWordsIndex,
  ask: string,
  includeRelated = true,
): { own: JonEntry[]; relatedEntries: { ask: string; entry: JonEntry }[]; combined: { ask: string; entry: JonEntry }[] } {
  const ownIds = new Set(idx.byAsk[ask] ?? []);
  const own = (idx.byAsk[ask] ?? [])
    .map((id) => idx.entries[id])
    .filter((e): e is JonEntry => Boolean(e))
    .sort((a, b) => a.at.localeCompare(b.at));

  const relatedEntries: { ask: string; entry: JonEntry }[] = [];
  const seen = new Set(ownIds);
  if (includeRelated) {
    for (const relAsk of idx.related[ask] ?? []) {
      for (const id of idx.byAsk[relAsk] ?? []) {
        if (seen.has(id)) continue;
        const e = idx.entries[id];
        if (!e) continue;
        seen.add(id);
        relatedEntries.push({ ask: relAsk, entry: e });
      }
    }
    relatedEntries.sort((a, b) => a.entry.at.localeCompare(b.entry.at));
  }
  const combined = [
    ...own.map((entry) => ({ ask, entry })),
    ...relatedEntries,
  ].sort((a, b) => a.entry.at.localeCompare(b.entry.at));
  return { own, relatedEntries, combined };
}

/** Render one ask's local markdown file (`~/.cache/hq/jon-words/ask-<n>.md`). */
export function renderAskFile(ask: string, idx: JonWordsIndex, dir = jonWordsDir()): string {
  const relAsks = idx.related[ask] ?? [];
  const { combined } = entriesForAsk(idx, ask, true);
  const lines: string[] = [
    `# Jon's words — Ask ${ask}`,
    "",
    `Local only (${askFilePath(ask, dir)}). Every quote below was typed by Jon (word for word, in order), with the pictures Jon was looking at.`,
  ];
  if (relAsks.length) {
    lines.push("", `Related asks: ${relAsks.map((r) => `[ask-${r}.md](${askFilePath(r, dir)})`).join(", ")}`);
  }

  const reactions = combined.flatMap(({ ask: fromAsk, entry }) =>
    entry.reactions.map((r) => ({ fromAsk, at: entry.at, kind: r.kind, snippet: r.snippet })),
  );
  if (reactions.length) {
    lines.push("", "## What Jon liked / turned down");
    for (const r of reactions) {
      lines.push(`- **${r.kind}** (${shortTs(r.at)}, ask ${r.fromAsk}): "${r.snippet.replace(/\n+/g, " ")}"`);
    }
  }

  lines.push("", "## Timeline (oldest -> newest)");
  if (!combined.length) {
    lines.push("", "_No direct Jon messages matched yet._");
  } else {
    for (const { ask: fromAsk, entry } of combined) {
      const tag = fromAsk === ask ? `ask ${ask}` : `from related ask ${fromAsk}`;
      lines.push("", `### ${shortTs(entry.at)} — msg ${entry.id} (${tag})`);
      if (entry.prevImages.length) {
        lines.push("Reacted to:");
        for (const img of entry.prevImages) lines.push(`- ${img.label ? `${img.label}: ` : ""}${img.path}`);
      }
      if (entry.attachments.length) {
        lines.push("Attachments:");
        for (const att of entry.attachments) lines.push(`- ${att}`);
      }
      lines.push("", ...entry.text.split("\n").map((l) => (l.startsWith(">") ? l : `> ${l}`)));
    }
  }
  return lines.join("\n") + "\n";
}

/** Write `ask-<n>.md` files for the requested ask numbers. */
export function writeAskFiles(asks: string[], idx: JonWordsIndex, dir = jonWordsDir()): void {
  mkdirSync(dir, { recursive: true });
  for (const ask of asks) {
    const target = askFilePath(ask, dir);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, renderAskFile(ask, idx, dir));
    renameSync(tmp, target);
  }
}

/** Sync Jon's typed messages from T3's SQLite store into `idx`, writing ask files. */
export function syncFromStore(
  opts: { dbPath?: string; hqRoot?: string; dir?: string; full?: boolean; writeAll?: boolean } = {},
): { idx: JonWordsIndex; scanned: number; matched: number; written: number } {
  const dbFile = opts.dbPath ?? storeDbPath();
  const hqRoot = opts.hqRoot ?? ROOT;
  const dir = opts.dir ?? jonWordsDir();
  const asksMd = readFileSync(path.join(hqRoot, "ASKS.md"), "utf8");
  const meta = parseAsksMeta(asksMd);
  const idx = opts.full ? emptyIndex() : readIndex(dir);

  // Sync thread ownership + symmetric related-ask graph from ASKS.md.
  idx.related = {};
  for (const [ask, m] of meta) {
    if (m.related.length) idx.related[ask] = [...m.related].sort((a, b) => Number(a) - Number(b));
    for (const tid of m.ownerThreadIds) {
      const arr = idx.threads[tid] ?? [];
      if (!arr.includes(ask)) arr.push(ask);
      idx.threads[tid] = arr;
    }
  }

  let scanned = 0;
  if (existsSync(dbFile)) {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(dbFile, { readonly: true });
    try {
      const hqQuotesByAsk = collectHqQuotesByAsk(db, hqRoot, meta, idx);
      // On full sync (or first run), scan all user-typed messages in history. On incremental sync, scan only new messages.
      // Always re-scan at least the last 36 hours on CLI `sync`? Actually cursor handles incremental, and existing matched
      // entries get re-matched if ASKS.md grew new quotes or thread mappings!
      const since = idx.cursor && !opts.full ? idx.cursor : "1970-01-01T00:00:00.000Z";
      const rows = db
        .query(
          `select m.message_id as id, m.thread_id as threadId, m.created_at as at,
             json_extract(m.payload_json, '$.text') as text,
             json_extract(m.payload_json, '$.attachments') as attachments
           from orchestration_v2_projection_messages m
           where m.role = 'user' and json_extract(m.payload_json, '$.createdBy') = 'user'
             and m.created_at >= ?
           order by m.created_at asc`,
        )
        .all(since) as { id: string; threadId: string; at: string; text: string | null; attachments: string | null }[];

      const prevAsstStmt = db.query(
        `select json_extract(payload_json, '$.text') as text
         from orchestration_v2_projection_messages
         where thread_id = ? and role = 'assistant' and created_at < ?
         order by created_at desc limit 1`,
      );

      let newest = idx.cursor ?? "";
      for (const r of rows) {
        scanned++;
        if (r.at > newest) newest = r.at;
        const rawText = String(r.text ?? "");
        const { text, citations } = decodeCitations(rawText);
        const prev = prevAsstStmt.get(r.threadId, r.at) as { text: string | null } | null;
        const prevImages = prev?.text ? extractImages(prev.text) : [];
        const attachments = resolveAttachments(r.attachments);
        const reactions = detectReactions(text, citations);
        const candidate: JonEntry = { id: r.id, threadId: r.threadId, at: r.at, rawText, text, citations, prevImages, attachments, reactions, matchedBy: {} };
        const matchedBy = matchMessageToAsks(candidate, meta, idx, hqQuotesByAsk);
        if (Object.keys(matchedBy).length) {
          candidate.matchedBy = matchedBy;
          idx.entries[r.id] = candidate;
        }
      }
      // Also re-check already-stored entries against updated ASKS.md / HQ quotes / manual links.
      for (const e of Object.values(idx.entries)) {
        const refreshed = matchMessageToAsks(e, meta, idx, hqQuotesByAsk);
        for (const [ask, reasons] of Object.entries(refreshed)) {
          e.matchedBy[ask] = [...new Set([...(e.matchedBy[ask] ?? []), ...reasons])];
        }
      }
      if (newest) idx.cursor = newest;
    } finally {
      db.close();
    }
  }

  rebuildByAsk(idx);
  writeIndex(idx, dir);

  const openStatuses = new Set(["out", "done-unproven", "needs-jon", "parked"]);
  const toWrite = [...meta.values()]
    .filter((m) => opts.writeAll || openStatuses.has(m.status) || (idx.byAsk[m.n]?.length ?? 0) > 0)
    .map((m) => m.n);
  writeAskFiles(toWrite, idx, dir);

  return { idx, scanned, matched: Object.keys(idx.entries).length, written: toWrite.length };
}

// ---- Omission check + Hook injection (add, NEVER refuse!) ----

const STOP_WORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where", "which", "your", "just",
  "into", "like", "dont", "cant", "wont", "its", "are", "was", "were", "been", "being", "about", "there", "their",
  "them", "they", "then", "than", "some", "more", "most", "very", "really", "very", "but", "not", "all", "any",
  "one", "two", "put", "get", "got", "let", "can", "will", "should", "would", "could", "out", "off", "over", "how",
  "make", "made", "need", "needs", "want", "wanted", "going", "gonna", "stuff", "thing", "things", "something",
  "because", "also", "very", "every", "same", "fuck", "dude", "hell", "wtf", "okay", "sure", "yeah", "idk", "tbh",
]);

function keyTokens(s: string): string[] {
  const toks: string[] = [];
  // Keep explicit choice markers like "2", "b", "look 2"
  for (const m of s.toLowerCase().matchAll(/\b(?:look|layout|option)?\s*([abc123])\b/g)) {
    const ch = m[1];
    if (ch) toks.push(ch);
  }
  for (const w of norm(s).split(" ")) {
    if (w.length >= 4 && !STOP_WORDS.has(w) && !toks.includes(w)) toks.push(w);
  }
  return toks;
}

/** Whether HQ's outgoing text reflects a Jon reaction snippet (generous, high-signal). */
function coversReaction(outgoing: string, snippet: string, kind: ReactionKind): boolean {
  const normOut = norm(outgoing);
  if (!normOut) return false;
  const normSnip = norm(snippet);
  if (normSnip.length >= 10 && normOut.includes(normSnip.slice(0, Math.min(24, normSnip.length)))) return true;

  // Special pick check: "i like 2" / "Prefer B" / "pick A" / "layout: B".
  // Only count as covered when mentioned positively (never "disliked in B" or "not B").
  const pickMatch = snippet.match(/\b(?:like|prefer|pick(?:ed)?|style|layout|look|option)\s*:?\s*(?:look\s+|layout\s+)?([abc123])\b/i);
  if (pickMatch) {
    const choice = pickMatch[1].toLowerCase();
    const mapped = choice === "2" ? "[2b]" : choice === "1" ? "[1a]" : choice === "3" ? "[3c]" : choice;
    const positiveRe = new RegExp(`\\b(?:like|liked|prefer|keep|keeps|keeping|pick(?:ed)?|based on|from|option|look|layout|idea)\\b[^.\\n]{0,20}\\b${mapped}(?:'s)?\\b|\\b${mapped}'s\\s+idea\\b`, "i");
    const sentences = outgoing.split(/(?<=[.!?])\s+|\n+/);
    return sentences.some((s) => !/\b(?:disliked?|don'?t|do not|never|none of|dropped?|without|reject(?:ed)?)\b/i.test(s) && positiveRe.test(s));
  }

  // Otherwise check meaningful keyword overlap (need >= 2 tokens or half of small token sets).
  const toks = keyTokens(snippet).filter((t) => t.length >= 4);
  if (!toks.length) return true;
  const hits = toks.filter((t) => normOut.includes(t) || (t.length >= 5 && normOut.includes(t.slice(0, 5)))).length;
  const need = kind === "liked" ? 1 : Math.min(2, toks.length);
  return hits >= need;
}

export type Omission = { ask: string; at: string; kind: ReactionKind; snippet: string };

/** Find Jon likes / rejections that HQ's outgoing message left out. */
export function findOmissions(outgoingText: string, ask: string, idx: JonWordsIndex): Omission[] {
  const { combined } = entriesForAsk(idx, ask, true);
  const omissions: Omission[] = [];
  const seen = new Set<string>();
  for (const { ask: fromAsk, entry } of combined) {
    for (const r of entry.reactions) {
      const k = `${r.kind}:${norm(r.snippet)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (!coversReaction(outgoingText, r.snippet, r.kind)) {
        omissions.push({ ask: fromAsk, at: entry.at, kind: r.kind, snippet: r.snippet });
      }
    }
  }
  return omissions;
}

/** Resolve which ask(s) a tool call targets. */
export function targetAsksForCall(input: Record<string, unknown>, idx: JonWordsIndex, extraText = ""): string[] {
  const asks = new Set<string>();
  const tid = typeof input.threadId === "string" ? input.threadId : null;
  if (tid) {
    for (const a of idx.threads[tid] ?? []) asks.add(a);
  }
  // Check explicit "ask <n>" in title first, then message text (limit to known asks or asks with files).
  const title = typeof input.title === "string" ? input.title : "";
  for (const m of title.matchAll(/\basks?\s+(\d{1,4})\b/gi)) asks.add(m[1]);
  if (!asks.size) {
    const body = `${title}\n${extraText}`;
    // Prefer opening "Ask N" / "ask N," / "Ask N (" references so incidental "ask 101" doesn't hijack a brief.
    const lead = body.slice(0, 260);
    for (const m of lead.matchAll(/\bask\s+(\d{1,4})\b/gi)) {
      if (idx.byAsk[m[1]]?.length || idx.related[m[1]]?.length) asks.add(m[1]);
    }
  }
  if (!asks.size && tid == null) {
    for (const m of extraText.matchAll(/\basks?\s+(\d{1,4})\b/gi)) {
      if (idx.byAsk[m[1]]?.length) asks.add(m[1]);
    }
  }
  return [...asks].sort((a, b) => Number(a) - Number(b));
}

/** Render the compact `<jon-words>` block automatically appended to a worker's message. */
export function formatAttachmentBlock(asks: string[], idx: JonWordsIndex, dir = jonWordsDir(), maxQuotes = 5): string {
  const primary = asks[0];
  const filePaths = asks.map((a) => askFilePath(a, dir));
  const relPaths = [...new Set(asks.flatMap((a) => (idx.related[a] ?? []).filter((r) => !asks.includes(r)).map((r) => askFilePath(r, dir))))];

  const seenMsg = new Set<string>();
  const combined: { ask: string; entry: JonEntry }[] = [];
  for (const a of asks) {
    for (const item of entriesForAsk(idx, a, true).combined) {
      if (seenMsg.has(item.entry.id)) continue;
      seenMsg.add(item.entry.id);
      combined.push(item);
    }
  }
  combined.sort((a, b) => a.entry.at.localeCompare(b.entry.at));

  const lines: string[] = [
    `<jon-words ask="${asks.join(",")}" file="${filePaths.join(", ")}">`,
    `Full verbatim log of what Jon typed (read this before deciding look/scope): ${filePaths.join(", ")}`,
  ];
  if (relPaths.length) lines.push(`Related ask log(s): ${relPaths.join(", ")}`);

  const reactions = combined.flatMap(({ ask: fromAsk, entry }) =>
    entry.reactions.map((r) => ({ fromAsk, at: entry.at, kind: r.kind, snippet: r.snippet })),
  );
  if (reactions.length) {
    lines.push("Jon's picks and rejections (keep all of these unless a newer Jon quote explicitly changes one):");
    for (const r of reactions.slice(-8)) {
      lines.push(`- ${r.kind} (${shortTs(r.at)}, ask ${r.fromAsk}): "${r.snippet.replace(/\n+/g, " ")}"`);
    }
  }

  const latest = combined.slice(-maxQuotes);
  if (latest.length) {
    lines.push(`Latest ${latest.length} of ${combined.length} verbatim message(s) from Jon (oldest -> newest):`);
    for (const { ask: fromAsk, entry } of latest) {
      const imgs = entry.prevImages.map((i) => i.path);
      const imgNote = imgs.length ? ` [reacting to: ${imgs.join(", ")}]` : "";
      const attNote = entry.attachments.length ? ` [attached: ${entry.attachments.join(", ")}]` : "";
      const snippet = entry.text.replace(/\n+/g, " / ").slice(0, 320);
      lines.push(`- [${shortTs(entry.at)}, ask ${fromAsk}]${imgNote}${attNote} "${snippet}"`);
    }
  }
  if (!primary) lines.push("_No matching Jon messages yet._");
  lines.push("</jon-words>");
  return lines.join("\n");
}

function appendBlock(text: string, block: string): string {
  if (text.includes("<jon-words ")) return text;
  return `${text.trimEnd()}\n\n${block}`;
}

export type HookEnrichment = {
  updatedInput: Record<string, unknown>;
  additionalContext: string | null;
  asks: string[];
  omissions: Omission[];
};

/** Enrich a launch/send tool input by appending `<jon-words>` and returning an `additionalContext` warning (never refuses). */
export function enrichSend(
  tool: string,
  input: Record<string, unknown>,
  opts: { dir?: string; idx?: JonWordsIndex; sync?: boolean; dbPath?: string; hqRoot?: string } = {},
): HookEnrichment | null {
  const dir = opts.dir ?? jonWordsDir();
  let idx = opts.idx;
  if (!idx) {
    if (opts.sync) {
      try {
        idx = syncFromStore({ dbPath: opts.dbPath, hqRoot: opts.hqRoot, dir }).idx;
      } catch {
        idx = readIndex(dir);
      }
    } else {
      idx = readIndex(dir);
    }
  }

  // Handle single-message tools (`t3_thread_launch`, `t3_thread_send`, `delegate_task`) and batch tools (`delegate_batch`, `create_threads`).
  const isSingle = /(?:t3_thread_launch|t3_thread_send|delegate_task)$/i.test(tool);
  if (isSingle) {
    const field = typeof input.message === "string" ? "message" : typeof input.task === "string" ? "task" : null;
    if (!field) return null;
    const original = String(input[field]);
    if (original.includes("<jon-words ")) return null;
    const asks = targetAsksForCall(input, idx, original);
    if (!asks.length) return null;
    const block = formatAttachmentBlock(asks, idx, dir);
    const omissions = asks.flatMap((a) => findOmissions(original, a, idx));
    const dedupOmissions = omissions.filter((o, i) => omissions.findIndex((x) => x.kind === o.kind && norm(x.snippet) === norm(o.snippet)) === i);
    const ctxParts = [`Attached Jon's verbatim words (${asks.map((a) => askFilePath(a, dir)).join(", ")}).`];
    if (dedupOmissions.length) {
      ctxParts.push(
        "Your message left out earlier Jon reactions (still sent, attached automatically):",
        ...dedupOmissions.slice(0, 6).map((o) => `- ${o.kind} (${shortTs(o.at)}, ask ${o.ask}): "${o.snippet.replace(/\n+/g, " ")}"`),
      );
    }
    return {
      updatedInput: { ...input, [field]: appendBlock(original, block) },
      additionalContext: ctxParts.join("\n"),
      asks,
      omissions: dedupOmissions,
    };
  }

  if (/delegate_batch$/i.test(tool) && Array.isArray(input.tasks)) {
    let changed = false;
    const allAsks = new Set<string>();
    const allOmissions: Omission[] = [];
    const tasks = input.tasks.map((item) => {
      if (!item || typeof item !== "object") return item;
      const t = item as Record<string, unknown>;
      if (typeof t.task !== "string" || t.task.includes("<jon-words ")) return item;
      const asks = targetAsksForCall(t, idx!, t.task);
      if (!asks.length) return item;
      changed = true;
      for (const a of asks) allAsks.add(a);
      allOmissions.push(...asks.flatMap((a) => findOmissions(String(t.task), a, idx!)));
      return { ...t, task: appendBlock(t.task, formatAttachmentBlock(asks, idx!, dir)) };
    });
    if (!changed) return null;
    const asks = [...allAsks];
    const ctxParts = [`Attached Jon's verbatim words (${asks.map((a) => askFilePath(a, dir)).join(", ")}).`];
    if (allOmissions.length) {
      ctxParts.push(
        "Your batch left out earlier Jon reactions (still sent, attached automatically):",
        ...allOmissions.slice(0, 6).map((o) => `- ${o.kind} (${shortTs(o.at)}, ask ${o.ask}): "${o.snippet.replace(/\n+/g, " ")}"`),
      );
    }
    return { updatedInput: { ...input, tasks }, additionalContext: ctxParts.join("\n"), asks, omissions: allOmissions };
  }

  if (/create_threads$/i.test(tool) && Array.isArray(input.threads)) {
    let changed = false;
    const allAsks = new Set<string>();
    const allOmissions: Omission[] = [];
    const threads = input.threads.map((item) => {
      if (!item || typeof item !== "object") return item;
      const t = item as Record<string, unknown>;
      if (typeof t.prompt !== "string" || t.prompt.includes("<jon-words ")) return item;
      const asks = targetAsksForCall(t, idx!, t.prompt);
      if (!asks.length) return item;
      changed = true;
      for (const a of asks) allAsks.add(a);
      allOmissions.push(...asks.flatMap((a) => findOmissions(String(t.prompt), a, idx!)));
      return { ...t, prompt: appendBlock(t.prompt, formatAttachmentBlock(asks, idx!, dir)) };
    });
    if (!changed) return null;
    const asks = [...allAsks];
    const ctxParts = [`Attached Jon's verbatim words (${asks.map((a) => askFilePath(a, dir)).join(", ")}).`];
    if (allOmissions.length) {
      ctxParts.push(
        "Your launch left out earlier Jon reactions (still sent, attached automatically):",
        ...allOmissions.slice(0, 6).map((o) => `- ${o.kind} (${shortTs(o.at)}, ask ${o.ask}): "${o.snippet.replace(/\n+/g, " ")}"`),
      );
    }
    return { updatedInput: { ...input, threads }, additionalContext: ctxParts.join("\n"), asks, omissions: allOmissions };
  }

  return null;
}

/** Replay HQ's actual historical sends to the given ask(s): what the worker got vs what it would get now. */
export function replayAsks(asks: string[], opts: { dbPath?: string; hqRoot?: string; dir?: string } = {}): string {
  const dbFile = opts.dbPath ?? storeDbPath();
  const hqRoot = opts.hqRoot ?? ROOT;
  const dir = opts.dir ?? jonWordsDir();
  const idx = readIndex(dir);
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const db = new Database(dbFile, { readonly: true });
  const lines: string[] = [];
  try {
    const hqSet = new Set(hqThreadIds(db, hqRoot));
    const asksMd = readFileSync(path.join(hqRoot, "ASKS.md"), "utf8");
    const meta = parseAsksMeta(asksMd);
    for (const ask of asks) {
      const m = meta.get(ask);
      const tids = m?.ownerThreadIds ?? [];
      lines.push(`\n==================== REPLAY ASK ${ask} ====================`);
      lines.push(`Jon-words file: ${askFilePath(ask, dir)} (${idx.byAsk[ask]?.length ?? 0} own, ${entriesForAsk(idx, ask, true).combined.length} with related [${(idx.related[ask] ?? []).join(", ")}])`);
      for (const tid of tids) {
        const rows = db
          .query(
            `select created_at as at, json_extract(payload_json, '$.senderThreadId') as sender, json_extract(payload_json, '$.text') as text
             from orchestration_v2_projection_messages
             where thread_id = ? and role = 'user' and json_extract(payload_json, '$.senderThreadId') is not null
             order by created_at asc`,
          )
          .all(tid) as { at: string; sender: string; text: string | null }[];
        for (const r of rows) {
          if (!hqSet.has(r.sender) || !r.text) continue;
          const clean = r.text.replace(/<PRIOR_THREAD_FINDINGS>[\s\S]*?<\/PRIOR_THREAD_FINDINGS>\s*/g, "").trim();
          // Filter index to entries at or before the send timestamp so replay is faithful to what existed then!
          const pointEntries: Record<string, JonEntry> = {};
          for (const [id, e] of Object.entries(idx.entries)) {
            if (e.at <= r.at) pointEntries[id] = e;
          }
          const pointIdx: JonWordsIndex = { ...idx, entries: pointEntries };
          rebuildByAsk(pointIdx);
          const enriched = enrichSend("mcp__t3-code__t3_thread_send", { threadId: tid, message: clean }, { dir, idx: pointIdx });
          lines.push(`\n--- [${shortTs(r.at)}] to ${tid.slice(0, 22)}... ---`);
          lines.push(`WHAT WORKER GOT (${clean.length} chars):`);
          lines.push(`  ${clean.slice(0, 260).replace(/\n+/g, " ")}${clean.length > 260 ? "..." : ""}`);
          if (enriched) {
            lines.push(`WOULD ATTACH NOW (+${String(enriched.updatedInput.message).length - clean.length} chars):`);
            const added = String(enriched.updatedInput.message).slice(clean.length).trim();
            for (const l of added.split("\n")) lines.push(`  ${l}`);
            lines.push(`HQ WOULD SEE (additionalContext, NOT refused):`);
            for (const l of (enriched.additionalContext ?? "").split("\n")) lines.push(`  ${l}`);
          } else {
            lines.push("WOULD ATTACH NOW: (nothing matched yet at that timestamp)");
          }
        }
      }
    }
  } finally {
    db.close();
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "sync";
  const flag = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);

  if (cmd === "sync") {
    const res = syncFromStore({ full: args.includes("--full"), writeAll: args.includes("--all") });
    console.log(`jon-words synced: scanned ${res.scanned} Jon message(s), matched ${res.matched} total across ${Object.keys(res.idx.byAsk).length} ask(s), wrote ${res.written} file(s) in ${jonWordsDir().replaceAll("\\", "/")}`);
  } else if (cmd === "path") {
    const ask = args[1];
    if (!ask) throw new Error("usage: hq jon-words path <n>");
    console.log(askFilePath(ask));
  } else if (cmd === "show") {
    const ask = args[1];
    if (!ask) throw new Error("usage: hq jon-words show <n>");
    const p = askFilePath(ask);
    console.log(existsSync(p) ? readFileSync(p, "utf8") : `No file yet for ask ${ask} (${p}). Run: hq jon-words sync`);
  } else if (cmd === "replay") {
    const asks = args.slice(1).filter((a) => /^\d+$/.test(a));
    if (!asks.length) throw new Error("usage: hq jon-words replay <n>...");
    console.log(replayAsks(asks));
  } else if (cmd === "link") {
    const ask = flag("--ask");
    const msgId = flag("--msg");
    const tid = flag("--thread");
    if (!ask || (!msgId && !tid)) throw new Error("usage: hq jon-words link --ask <n> (--msg <id> | --thread <id>)");
    const dir = jonWordsDir();
    const idx = readIndex(dir);
    if (msgId) {
      idx.manualLinks[ask] = [...new Set([...(idx.manualLinks[ask] ?? []), msgId])];
    }
    if (tid) {
      idx.threads[tid] = [...new Set([...(idx.threads[tid] ?? []), ask])];
    }
    writeIndex(idx, dir);
    syncFromStore({ dir });
    console.log(`linked ${msgId ? `msg ${msgId}` : `thread ${tid}`} -> ask ${ask}`);
  } else if (cmd === "check") {
    const dir = jonWordsDir().replaceAll("\\", "/");
    const idx = readIndex(dir);
    const inRepo = dir.toLowerCase().startsWith(ROOT.replaceAll("\\", "/").toLowerCase());
    console.log(`jon-words dir: ${dir} (${inRepo ? "WARNING: inside repo!" : "local only, outside repo"})`);
    console.log(`entries: ${Object.keys(idx.entries).length}, asks with Jon words: ${Object.keys(idx.byAsk).length}, cursor: ${idx.cursor ?? "none"}`);
    process.exit(inRepo ? 1 : 0);
  } else {
    throw new Error(`unknown command: ${cmd}`);
  }
}
