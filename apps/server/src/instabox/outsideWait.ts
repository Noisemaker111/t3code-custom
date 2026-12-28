/**
 * Reads a shell command that only waits for something outside the thread's box: a run or pull request on
 * GitHub, or time to pass. T3 can do that waiting itself. Anything it does not fully understand, or that
 * could change a file, is not such a command.
 */
export interface OutsideWait {
  /** The folder it goes to first, if any. */
  readonly folder: string | null;
  /** `owner/name` when it names one. */
  readonly repository: string | null;
  readonly runs: ReadonlyArray<string>;
  /** With `checks`, the end of its checks is waited for too, else only its merge or close. */
  readonly pulls: ReadonlyArray<{ readonly number: string; readonly checks: boolean }>;
  /** What it sleeps for when it waits for nothing else. */
  readonly seconds: number;
  /** It waits for a run or pull request that the command finds out itself, so nobody else knows it. */
  readonly unnamed: boolean;
  /** It fetches a branch again and again until somebody else's work is on it. */
  readonly branch: boolean;
}

interface Found {
  folder: string | null;
  repository: string | null;
  readonly runs: Set<string>;
  readonly pulls: Map<string, boolean>;
  seconds: number;
  /** The loops it is in; a `while` or `until` goes round until what it asks about has changed. */
  readonly loops: Array<"waits" | "counts">;
  unnamed: boolean;
  branch: boolean;
}

/** Stands in a word for what only the shell knows. */
const UNKNOWN = "\0";
const READERS = new Set(
  "echo printf true false : [ [[ test date grep head tail cut tr wc sort uniq jq cat read break continue exit set".split(
    " ",
  ),
);
const LEADING = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "time"]);
const ENDING = new Set(["done", "fi", "}"]);
/** What a pull request's merge or close settles. */
const STATE_FIELDS = new Set(["state", "number", "mergedAt", "closedAt", "merged", "url", "title"]);
const LONG_SLEEP_SECONDS = 60;
const UNITS: Readonly<Record<string, number>> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };

const secondsOf = (word: string) => {
  const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(word);
  return match === null ? null : Number(match[1]) * UNITS[match[2]!]!;
};

/** Where the `)` is that closes what opened just before `from`; -1 without one. */
function closing(text: string, from: number): number {
  let depth = 1;
  let quote = "";
  for (let at = from; at < text.length; at += 1) {
    const char = text[at]!;
    if (char === "\\" && quote !== "'") at += 1;
    else if (quote === "'") quote = char === "'" ? "" : quote;
    else if (char === '"') quote = quote === '"' ? "" : '"';
    else if (char === "'" && quote === "") quote = "'";
    else if (char === "(") depth += 1;
    else if (char === ")" && (depth -= 1) === 0) return at;
  }
  return -1;
}

function gh(words: ReadonlyArray<string>, found: Found): boolean {
  const rest: Array<string> = [];
  const flags = new Map<string, string>();
  const valued = new Set(
    ["-R", "--repo", "--json", "-q", "--jq", "-t", "--template", "-i", "--interval"].concat(
      ["-L", "--limit", "-w", "--workflow", "-b", "--branch", "-s", "--status", "-j", "--job"],
      ["-e", "--event", "-u", "--user", "-c", "--commit", "-S", "--search", "-H", "--head"],
      ["-B", "--base", "-A", "--author", "--state"],
    ),
  );
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at]!;
    if (!word.startsWith("-")) rest.push(word);
    else if (word.includes("=")) flags.set(word.split("=")[0]!, word.slice(word.indexOf("=") + 1));
    else if (valued.has(word)) flags.set(word, words[(at += 1)] ?? "");
    else flags.set(word, "");
  }
  const [what, verb, target] = rest;
  const watches = verb === "watch" || flags.has("--watch");
  const does = `${what} ${verb}`;
  if (does === "run list" || does === "pr list") return true;
  if (!["run watch", "run view", "pr view", "pr checks"].includes(does)) return false;
  const address = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|actions\/runs)\/(\d+)/.exec(
    target ?? "",
  );
  const named = address?.[1] ?? flags.get("-R") ?? flags.get("--repo");
  if (named !== undefined) {
    const repository = named.toLowerCase();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) return false;
    if (found.repository !== null && found.repository !== repository) return false;
    found.repository = repository;
  }
  // Any other look only reports what is there when the wait is over.
  if (!watches && !found.loops.includes("waits") && found.seconds < LONG_SLEEP_SECONDS) return true;
  const number = address?.[2] ?? target ?? "";
  if (!/^\d+$/.test(number)) {
    // Also `gh pr checks` with no number: which pull request that is depends on the box's branch.
    found.unnamed = true;
    return true;
  }
  if (what === "run") {
    found.runs.add(number);
    return true;
  }
  const fields = (flags.get("--json") ?? "").split(",").filter(Boolean);
  const checks = verb === "checks" || fields.includes("statusCheckRollup");
  if (!checks && !fields.every((field) => STATE_FIELDS.has(field))) return false;
  found.pulls.set(number, checks || found.pulls.get(number) === true);
  return true;
}

/** What git only reads, besides the fetch that brings a branch up to date. */
const GIT_READERS = new Set(
  "fetch ls-remote ls-tree log show diff grep rev-parse rev-list merge-base cat-file".split(" "),
);

function git(args: ReadonlyArray<string>, found: Found): boolean {
  let at = 0;
  while (args[at] === "-C") at += 2;
  const verb = args[at] ?? "";
  if (!GIT_READERS.has(verb) || args.some((arg) => arg.startsWith("--output"))) return false;
  if ((verb === "fetch" || verb === "ls-remote") && found.loops.includes("waits")) {
    found.branch = true;
  }
  return true;
}

function command(words: ReadonlyArray<string>, found: Found): boolean {
  let at = 0;
  while (at < words.length) {
    const word = words[at]!;
    if (!LEADING.has(word) && !/^\w+=/.test(word)) break;
    at += 1;
  }
  const [name, ...args] = words.slice(at);
  if (name === undefined) return true;
  if (name === "done") found.loops.pop();
  if (ENDING.has(name)) return args.length === 0;
  if (name === "for") return found.loops.push("counts") > 0;
  if (READERS.has(name)) return true;
  if (name === "export") return args.every((arg) => /^\w+(=|$)/.test(arg));
  if (name === "cd") {
    const folder = args[0] ?? "";
    if (args.length !== 1 || folder.includes(UNKNOWN)) return false;
    if (found.folder !== null && found.folder !== folder) return false;
    found.folder = folder;
    return true;
  }
  if (name === "sleep") {
    for (const arg of args) {
      const seconds = secondsOf(arg);
      if (found.loops.length > 0) continue;
      if (seconds === null) return false;
      found.seconds += seconds;
    }
    return args.length > 0;
  }
  if (name === "timeout") {
    // A tool's own limit is why it is there, so the wait goes on past it.
    const limit = args.findIndex((arg) => secondsOf(arg) !== null);
    return limit !== -1 && command(args.slice(limit + 1), found);
  }
  if (name === "bash" || name === "sh") {
    const [flag, text, ...more] = args;
    return /^-l?c$/.test(flag ?? "") && more.length === 0 && !!text && script(text, found);
  }
  if (name === "git") return git(args, found);
  return name === "gh" && gh(words.slice(at), found);
}

/** Goes through every command of a script, also those inside others. False for one that may do more. */
function script(text: string, found: Found): boolean {
  let words: Array<string> = [];
  let word: string | null = null;
  let redirect = "";
  const add = (more: string) => {
    word = (word ?? "") + more;
  };
  const endWord = () => {
    if (word === null) return true;
    const ended: string = word;
    word = null;
    if (redirect === "") {
      // Known before the rest is read, since what it asks can stand right behind it.
      const loop = ended === "while" || ended === "until";
      if (loop && words.every((one) => LEADING.has(one))) found.loops.push("waits");
      words.push(ended);
    }
    // What a command writes to a file is lost when it stops with its box.
    else if (redirect.includes(">") && redirect !== "<>" && ended !== "/dev/null") return false;
    redirect = "";
    return true;
  };
  const endCommand = () => {
    const fine = endWord() && redirect === "" && command(words, found);
    words = [];
    return fine;
  };
  /** Reads `$...` at `at` into the word; the last index it used, or -1. */
  const dollar = (at: number): number => {
    if (text.startsWith("$((", at)) {
      const end = text.indexOf("))", at);
      add(UNKNOWN);
      return end === -1 ? -1 : end + 1;
    }
    if (text[at + 1] === "(") {
      const end = closing(text, at + 2);
      add(UNKNOWN);
      return end !== -1 && script(text.slice(at + 2, end), found) ? end : -1;
    }
    const name = /^\$(?:\{\w+\}|\w+|[?#@*!$])/.exec(text.slice(at))?.[0];
    if (name === undefined) return -1;
    add(UNKNOWN);
    return at + name.length - 1;
  };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    if (char === "\\") {
      if (text[at + 1] !== "\n") add(text[at + 1] ?? "");
      at += 1;
    } else if (char === "'") {
      const end = text.indexOf("'", at + 1);
      if (end === -1) return false;
      add(text.slice(at + 1, end));
      at = end;
    } else if (char === '"') {
      add("");
      for (at += 1; text[at] !== '"'; at += 1) {
        const inner = text[at];
        if (inner === undefined || inner === "`") return false;
        if (inner === "\\") add(text[(at += 1)] ?? "");
        else if (inner === "$" && text[at + 1] !== '"') {
          if ((at = dollar(at)) === -1) return false;
        } else add(inner);
      }
    } else if (char === "$") {
      if ((at = dollar(at)) === -1) return false;
    } else if (char === "<" || char === ">") {
      if (/^\d$/.test(word ?? "")) word = null;
      if (!endWord()) return false;
      if (text.startsWith(">&1", at) || text.startsWith(">&2", at)) at += 2;
      else if (text[at + 1] === "(") {
        const end = closing(text, at + 2);
        if (char === ">" || end === -1 || !script(text.slice(at + 2, end), found)) return false;
        add(UNKNOWN);
        at = end;
      } else {
        redirect = /^(?:<>|>>|>|<(?!<))/.exec(text.slice(at))?.[0] ?? "";
        if (redirect === "") return false;
        at += redirect.length - 1;
      }
    } else if (char === "&" && text[at + 1] === ">") {
      if (!endWord()) return false;
      redirect = ">";
      at += 1;
    } else if (char === ";" || char === "\n" || char === "|" || char === "&") {
      if (char === "&" && text[at + 1] !== "&") return false;
      if (!endCommand()) return false;
      if ((char === "|" || char === "&") && text[at + 1] === char) at += 1;
    } else if (char === " " || char === "\t") {
      if (!endWord()) return false;
    } else if (char === "`" || char === "(" || char === ")") {
      return false;
    } else if (char === "#" && word === null) {
      const end = text.indexOf("\n", at);
      at = end === -1 ? text.length : end - 1;
    } else add(char);
  }
  return endCommand();
}

/** What a command waits for outside its box; null when it does anything else, or hardly waits. */
export function outsideWait(text: string): OutsideWait | null {
  const found: Found = {
    folder: null,
    repository: null,
    runs: new Set(),
    pulls: new Map(),
    seconds: 0,
    loops: [],
    unnamed: false,
    branch: false,
  };
  if (!script(text, found)) return null;
  const github = found.runs.size + found.pulls.size > 0 || found.unnamed || found.branch;
  if (!github && found.seconds < LONG_SLEEP_SECONDS) return null;
  return {
    folder: found.folder,
    repository: found.repository,
    runs: [...found.runs],
    pulls: [...found.pulls].map(([number, checks]) => ({ number, checks })),
    // A pause before or between looks at GitHub is not what is waited for.
    seconds: github ? 0 : found.seconds,
    unnamed: found.unnamed,
    branch: found.branch,
  };
}

/**
 * An agent may not wait for GitHub or for time in the middle of its turn: its box would stand idle with it.
 * Undefined for any other command.
 */
export function refusedWait(command: string, inBackground: boolean): string | undefined {
  const wait = outsideWait(command);
  if (wait === null) return undefined;
  if (wait.branch) {
    return "This fetches a branch until somebody else's work is on it, which would hold a box all that time, and T3 cannot tell when that is. If it comes with a pull request or run, wait for that one by its number, started with run_in_background. If another chat makes it, ask that chat with t3_thread_send to message you when it is there. Then end your turn: either one wakes you.";
  }
  if (wait.unnamed) {
    return "This waits for a run or pull request that the command looks up itself, so T3 cannot wait in its place. Look its number up first, then wait with that number in the command, started with run_in_background.";
  }
  if (inBackground) return undefined;
  return "This only waits, and a waiting chat must not hold a box. Start the same command with run_in_background, do what does not need its result, then call t3_background_wait and end your turn. T3 waits in its place and wakes you when it is over.";
}
