import { Buffer } from "node:buffer";
import { DEFAULT_PAGE_BYTES, MAX_PAGE_BYTES, readTextPage, type MessageMetadata } from "./archive.js";
import { RULER } from "./prompts.js";
import { nodeKey, type Kind, type Message, Store, type TreeNode, type ViewSnapshot } from "./store.js";

/** Why an attempt is a retry: the previous attempt's first defect, `null` on the first attempt. */
export type CompactionRetry = "head" | "length" | "marker" | "user";

export interface CompactionRequest {
  /** Local measurements only, for a whole (not paged) first merge. */
  mergeSample?: { sourceBytes: number; level: number; limitBytes: number };
  context: string;
  instruction: string;
  feedback: ReadonlyArray<{ reply: string; instruction: string }>;
  meta: {
    node: "leaf" | "merge";
    /** 1-based attempt within one compact() call. */
    attempt: number;
    retry: CompactionRetry | null;
  };
}

export type Summarize = (
  request: CompactionRequest,
  signal: AbortSignal,
) => Promise<string>;

/**
 * A model that writes summaries while the compressor's provider is down. It must call `admit` right before every
 * provider request and send nothing when that is false: the wait is over, or its allowance is spent.
 */
export type StandIn = (request: CompactionRequest, signal: AbortSignal, admit: () => boolean) => Promise<string>;

/**
 * The compressor refused every model eligible for one compaction, or no safe
 * candidate survived reserved-marker / false-speaker validation. The message carries no provider text.
 */
export class CompressorRefusedError extends Error {
  constructor() {
    super("compressor refused the compaction");
    this.name = "CompressorRefusedError";
  }
}

/** A failed provider request. Some SDK paths expose neither status nor a retry hint. */
export class CompressorProviderError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterMs?: number) {
    super(message);
    this.name = "CompressorProviderError";
  }
}

/** No provider failure occurred: for example, local admission denied a send or the reply contained a tool. */
export class CompressorLocalError extends Error {}

interface BackoffClock {
  now(): number;
  /** Schedule one wakeup and return its cancellation function. */
  schedule(wake: () => void, delayMs: number): () => void;
}

export interface MemoryOptions {
  nodeBytes?: number;
  viewBytes?: number;
  /** Upper compactor-context threshold; each batch targets half this size. */
  compactionViewBytes?: number;
  /** Source bytes per summarization page of an over-long node; 4..32768. */
  pageBytes?: number;
  jobs?: number;
  tries?: number;
  report?: (message: string) => void;
  /** Called after the last missing leaf is committed, not on opening an already complete view. */
  onReady?: () => void;
  /**
   * Optional importance hint for a level-0 leaf whose text is too long to keep verbatim. Its one sentence is
   * added to that leaf's compaction instruction. It is bounded and fail-open, and it never changes scheduling.
   */
  hint?: (source: { kind: Kind; text: string }, signal: AbortSignal) => Promise<string | undefined>;
  /** Bound for one hint call, in milliseconds; default 2000. */
  hintTimeoutMs?: number;
  /**
   * Asked at the start of each `settle` for a model that can stand in while the compressor's provider is down.
   * It writes only the leaves that wait needs, in at most RESCUE_CALLS calls. Undefined: the wait ends as before.
   */
  rescue?: () => StandIn | undefined;
  /** Monotonic milliseconds and wakeups for provider backoff. */
  backoffClock?: BackoffClock;
  /** A sample in [0, 1] for jitter; defaults to Math.random. */
  backoffRandom?: () => number;
}

export interface MemoryReadiness {
  state: "ready" | "catching-up" | "provider-unavailable" | "local-failure";
  /** All leaves awaiting a successful view commit, including those outside the admission window. */
  missingLeaves: number;
  /** Eligible parents waiting to start, excluding running jobs. */
  queuedMerges: number;
  /** Zero-based message id, absent when all leaves are built. */
  oldestMissing?: number;
  /** Current concurrency limit, not the number of free slots. Zero during a pause. */
  capacity: number;
}

export interface ViewPart {
  readonly l: number;
  readonly i: number;
}

/** Every memory tool's name. Their call records are skipped by search; recall and evidence are registered on their own. */
export const MEMORY_TOOL_NAMES = ["zoom", "date", "work", "chat_search", "chat_recall", "chat_evidence", "chat_decisions", "chat_work", "chat_project_evidence", "chat_explain"] as const;
/** Each search, recall or evidence result's text begins with its mark; search skips those results. */
export const MEMORY_RESULT_MARKS = ["[optchat search]", "[optchat recall]", "[optchat evidence]", "[optchat decisions]", "[optchat work]", "[optchat project evidence]", "[optchat explain]"] as const;
/** Every stored message kind, in the store's order. */
export const MESSAGE_KINDS = ["user", "talk", "tool", "echo", "note", "work"] as const satisfies readonly Kind[];
/** Deepest zoom that opens several levels at once: 2^4 = 16 lines. */
export const MAX_ZOOM_DEPTH = 4;
export const SEARCH_QUERY_CHARS = 200;
export const SEARCH_TERMS = 8;
export const SEARCH_LIMIT = 10;
export const SEARCH_MAX_LIMIT = 50;
/** A question word shorter than this many characters is not a ranking term. */
export const RANK_TERM_CHARS = 3;
/** Bytes of a search snippet before its whitespace is flattened and its cut marks added. */
const SNIPPET_BYTES = 240;
/** Bytes of a snippet kept before the first match. */
const SNIPPET_LEAD_BYTES = 80;

export interface SearchOptions {
  readonly kind?: Kind;
  readonly limit?: number;
  /** Only messages with id below this; a previous result's `next`. */
  readonly before?: number;
}

export interface RankOptions {
  /** How many ids to return at most, 1 to SEARCH_MAX_LIMIT. */
  readonly limit: number;
  /** Only messages with id below this, as in `search`. */
  readonly before?: number;
  /**
   * "bm25" (default): a word weighs max(0, ln((N - df + 0.5) / (df + 0.5))), so a word in half or more of the scanned
   * messages counts for nothing. "smoothed": ln(1 + (N - df + 0.5) / (df + 0.5)), always positive, so in a short chat a
   * message sharing only common words with the question still ranks.
   */
  readonly idf?: "bm25" | "smoothed";
}

export interface SearchHit {
  readonly id: number;
  readonly kind: Kind;
  readonly date: string;
  readonly snippet: string;
}

/** Hits newest first. `next` is the `before` value for older hits, or null when none remain. */
export interface SearchResult {
  readonly hits: ReadonlyArray<SearchHit>;
  readonly next: number | null;
  /**
   * Only when a query of two or more distinct words has no hit: how many searchable messages, under the same
   * kind and `before` bounds, contain each word alone, so a caller can see which word to drop.
   */
  readonly termCounts?: ReadonlyArray<{ readonly term: string; readonly messages: number }>;
  /**
   * Only with a `kind` or `before` bound, and only for a term whose count under those bounds is zero while the same
   * term appears in an unbounded message: the unfiltered count, so a caller sees that its own filter hid the hits.
   */
  readonly termCountsUnfiltered?: ReadonlyArray<{ readonly term: string; readonly messages: number }>;
}

/** Structured zoom result. `next` is the byte offset of the following page, or null. */
export interface ZoomPage {
  readonly text: string;
  readonly next: number | null;
  readonly totalBytes: number;
  readonly offset: number;
  /** For a single tool-call message: the first explicit durable result row's id; absent means no proven association. */
  readonly result?: number;
}

interface Job {
  controller: AbortController;
  done: Promise<void>;
}

interface Compactor {
  /** Messages covered by `parts`; always a prefix of the built view. */
  length: number;
  parts: ViewPart[];
  bytes: number;
  pending: boolean;
}

interface CommitPlan {
  next: ViewSnapshot;
  first: number;
  view: ViewPart[];
  bytes: number;
  compacting: boolean;
  compactor: Compactor;
}

/** Level-0 nodes admitted but not yet built, at most this many, regardless of `jobs`. */
const ADMISSION_WINDOW = 8;
const MIN_PAGE_BYTES = 4;
/** One wait's allowance of stand-in calls. A late failure is charged to the wait that sent the call, not to a newer one. */
interface Wait {
  readonly summarize: StandIn | undefined;
  left: number;
  /** Calls promised to running jobs and not sent yet. */
  reserved: number;
}

/** A job that may use the stand-in: the wait that pays for it, and its own promised calls. */
interface Rescue {
  readonly wait: Wait;
  promised: number;
  /** It sent at least one request. */
  sent: boolean;
}

/** Calls one waiting turn may send to the stand-in model while the compressor's provider is down, retries included. */
export const RESCUE_CALLS = 32;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 120_000;
const RETRY_AFTER_MAX_MS = 10 * 60_000;
const BACKOFF_MAX_FAILURES = 1 + Math.ceil(Math.log2(BACKOFF_MAX_MS / BACKOFF_BASE_MS));
const RETRY_AFTER_BACKOFF = Symbol("retry compaction after provider backoff");
const BACKOFF_CLOCK: BackoffClock = {
  now: () => performance.now(),
  schedule(wake, delayMs) {
    const timer = setTimeout(wake, delayMs);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

function failureDetail(error: unknown): string {
  // Rejection values are arbitrary: formatting itself may throw.
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return "unprintable error";
  }
}

/** Observers may throw, reject or call close(), which awaits in-flight jobs. */
function observe(callback: () => void): void {
  try {
    void Promise.resolve(callback()).catch(() => {});
  } catch {
    // An observer cannot fail the job it observes.
  }
}

/** Marks and joins a source-derived stand-in: an excerpt of the source, never a summary. */
const EXTRACTIVE_MARK = "[unsummarized: compressor refused] ";
const EXTRACTIVE_JOIN = " | ";
/** The marker as a reply may echo it: reserved for code-made stand-ins, never accepted from the compressor. */
const MARK_TEXT = EXTRACTIVE_MARK.trimEnd();

/*
 * One forbidden head at the start of a compressor reply: the id+n| heads,
 * labels, tags and commentary the system block forbids ("476+4|",
 * "Compacted line (≤512 bytes):", "<merged-line id=…>", "The merged line
 * below covers …"). Anchored and case-insensitive; ordinary openings such as
 * "user: …", "Eric's …" or "Finding: …" do not match. Heads can stack, so
 * replyHead strips them repeatedly.
 */
const HEAD_ID = String.raw`\d+(?:[+\-–]\d+)?`;
const HEAD_IDS = String.raw`${HEAD_ID}(?:(?:\s*,\s*|\s+and\s+|\s+)${HEAD_ID})*`;
const HEAD_WORDS = String.raw`(?:\s*[,;]|\s+(?:\([^)\n]*\)|\d+-byte|(?:≤|<=?)\s*\d+|${HEAD_ID}|of|for|messages?|msgs?|and|with|merged|covers|within|under|or|less|at|most|max|limit|ruler|respected|bytes|lines?|chat|output|to|into|one|single|result))*`;
const HEAD_LABEL = String.raw`(?:compact(?:ed|ion)|compress(?:ed|ion)|merged?|lines?|summary)` +
  String.raw`(?:${HEAD_WORDS}\s*:(?!\d)|(?:\s+lines?)?\s*(?:${HEAD_IDS}\s*)?\([^)\n]*\)[^:\n]{0,60}:(?!\d))`;
const HEAD = new RegExp(
  String.raw`^(?:[\p{Extended_Pictographic}⁂]\uFE0F?\s*)?(?:` + [
    String.raw`<\/?[a-z][\w-]*(?:\s[^>\n]*)?>`, // <summary>, <merged-line id="…">, <chat>
    String.raw`\[\/?merged-line\b[^\]\n]*\]`, // [merged-line id="…"]
    "```[\\w-]*", // code fence
    String.raw`the\s+(?:merged|compressed|compacted|summary)\s+line\s+(?:is|covers|below|above)\b[^\n.]*\.?(?:\s+It\s+is\s+\d+\s+bytes\b[^\n.]*\.?)?`,
    HEAD_LABEL, // Compaction 725 (medium): / Merged line (476+2, 478+2):
    String.raw`(?:compact(?:ed|ion)|compress(?:ed|ion)|merged?)\b[^\n]{0,120}:[ \t]*\n\s*\n`, // Compaction line, rewritten to fit 512 bytes:⏎⏎
    String.raw`(?:messages?|msgs?)\s+${HEAD_IDS}\s*(?:\([^)\n]*\))?\s*:(?!\d)`, // Msgs 5672–5687 (high, finding):
    String.raw`${HEAD_IDS}\s*\|`, // 476+4| / 908 |
    String.raw`${HEAD_IDS}\s*:(?!\d)`, // 921: / 936-939:
    String.raw`${HEAD_IDS}\s+merged?(?:\s*\([^)\n]*\))?\s*:(?!\d)`, // 634+1 and 635+1 merged (≤512 bytes):
    String.raw`${HEAD_IDS}\s*(?:\([^)\n]*\)|\[[^\]\n]*\])\s*:(?!\d)`, // 626 [finding, high]:
    String.raw`${HEAD_IDS}\s+(?=${HEAD_LABEL})`, // 715+1 Compaction 716 (medium):
  ].join("|") + String.raw`)\s*`,
  "iu",
);
const HEAD_FEEDBACK =
  "Your line began with a head or preamble. Write only the summary line for the same <input>, with no id+n| head, label, tag or commentary.";
const MARK_FEEDBACK =
  `Your line began with "${MARK_TEXT}", a marker only the code writes. Write the summary line itself for the same <input>, without that marker.`;
const USER_FEEDBACK =
  'Your line attributed an item to the user, but no message in this task was written by the user. Write the line again for the same <input> without a user speaker header (including nested or wrapped headers). Preserve genuine quoted text exactly.';

/** Speaker headers can nest behind kinds, metadata and presentational wrappers. */
const SPEAKER_LABEL = /(user|talk|tool|echo|note|work|finding|decision)s?(?:\s*(?:\([^\n)]*\)|\[[^\n\]]*\]))?\s*(?:\*{1,2}|_{1,2}|[\])}])?\s*:\s*/iy;
const SPEAKER_WRAPPER = /<([a-z][\w-]*)(?:\s[^>\n]*)?>\s*/iy;
const ITEM_PREFIX = /(?:[-*+•]|\d+[.)])\s+/y;

/**
 * Recognize attribution, not every occurrence of "user:". Only item starts and
 * chains of speaker headers/wrappers are structural; ordinary prose and quoted
 * strings (including their semicolons) are content. Inspect before cutting heads
 * too, since a head such as <user> would otherwise erase the false attribution.
 * Pass the production head offset to reuse its source-range-aware scan; the
 * default recognizes presentational heads without assuming any source ids.
 */
export function hasUserSpeaker(reply: string, head = replyHead(reply)): boolean {
  let header = true;
  for (let i = 0; i < reply.length;) {
    if (i === head) header = true;
    const char = reply[i]!;
    if (/\s/.test(char)) {
      if (char === "\n" || char === "\r") header = true;
      i++;
      continue;
    }
    if (char === ";" || char === "|") {
      header = true;
      i++;
      continue;
    }
    // Apostrophes in words are not opening quotes. Escaped delimiters do not
    // close a quote; backtick runs keep inline code and fenced text opaque.
    if (char === '"' || char === "“" || char === "‘" || char === "`" ||
      (char === "'" && (i === 0 || !/[\p{L}\p{N}_]/u.test(reply[i - 1]!)))) {
      let width = 1;
      if (char === "`") while (reply[i + width] === "`") width++;
      const close = char === "“" ? "”" : char === "‘" ? "’" : reply.slice(i, i + width);
      let end = i + width;
      for (; end < reply.length; end++) {
        if (reply[end] === "\\") {
          end++;
          continue;
        }
        if (reply.startsWith(close, end)) break;
      }
      if (end < reply.length) {
        i = end + close.length;
        header = false;
        continue;
      }
      // An unmatched opening quote at an item start is only a wrapper, not
      // evidence that the following speaker header is genuinely quoted text.
      i += width;
      continue;
    }
    if (header) {
      SPEAKER_LABEL.lastIndex = i;
      const label = SPEAKER_LABEL.exec(reply);
      if (label) {
        if (label[1]!.toLowerCase() === "user") return true;
        i = SPEAKER_LABEL.lastIndex;
        continue;
      }
      SPEAKER_WRAPPER.lastIndex = i;
      const wrapper = SPEAKER_WRAPPER.exec(reply);
      if (wrapper) {
        if (/^users?$/i.test(wrapper[1]!)) return true;
        i = SPEAKER_WRAPPER.lastIndex;
        continue;
      }
      ITEM_PREFIX.lastIndex = i;
      if (ITEM_PREFIX.test(reply)) {
        i = ITEM_PREFIX.lastIndex;
        continue;
      }
      if (char === "(" || char === "[" || char === "{" || char === ">" || char === "*" || char === "_") {
        i++;
        continue;
      }
    }
    header = false;
    i++;
  }
  return false;
}

/**
 * A leaf's own leading label: a message kind, or the "finding"/"decision" labels the compressor invents,
 * with an optional parenthetical ("echo (finding, medium): …"). Code replaces it with the leaf's kind.
 */
const LEAF_LABEL = /^(?:user|talk|tool|echo|note|work|finding|decision)s?(?:\s*\([^)\n]{0,40}\))?\s*:\s*/i;

/** What compact() needs to know about the node it summarizes. */
interface NodeInfo {
  mergeSample?: CompactionRequest["mergeSample"];
  node: "leaf" | "merge";
  /** Set on a leaf's final line only: the line then opens with this kind, made by code. */
  kind?: Kind;
  /** Whether a user message is among the node's covered messages. */
  user: boolean;
}

/** `text` as a line of a leaf of `kind`: its kind in front, any other leading label replaced. */
function withKind(text: string, kind: Kind): string {
  const rest = text.replace(LEAF_LABEL, "");
  return rest ? `${kind}: ${rest}` : text;
}

/*
 * A colon-less opening that names the task's own message ids ("1197 Live …",
 * "1191 ← store check", "Message 1185 records", "Echo 1211:"). A bare leading
 * number is only a head when it falls inside the task's own range, so a line
 * opening with a count ("1394 rows …") is not flagged.
 */
const OWN_HEAD = /^(?:(?:message|msg|echo|line|node)s?\s+)?(\d+)(?:[+\-–]\d*)?(?![\d.,%])\s*(?:←|->|→|—|–|-|:|\|)?\s*/iu;

/**
 * "Merged 2328+4 and 2332+4. …": a merge naming its children as a sentence. Colon forms are HEAD's; this
 * period form needs the own-range test because "Merged 14 PRs." is content.
 */
const OWN_MERGED = /^merged?\s+(?:lines?\s+)?(\d+)(?:[+\-–]\d*)?(?:\s*(?:,|and|&)\s*\d+(?:[+\-–]\d*)?)*\s*\.\s+/iu;

/** Length of the forbidden heads that open `reply`, 0 when it opens with the summary itself. */
function replyHead(reply: string, own?: { lo: number; hi: number }): number {
  let length = 0;
  for (;;) {
    const rest = reply.slice(length);
    const match = HEAD.exec(rest);
    if (match?.[0]) {
      length += match[0].length;
      continue;
    }
    if (own !== undefined) {
      const id = OWN_HEAD.exec(rest) ?? OWN_MERGED.exec(rest);
      if (id?.[0] && Number(id[1]) >= own.lo && Number(id[1]) <= own.hi) {
        length += id[0].length;
        continue;
      }
    }
    return length;
  }
}

export const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/** A hint as one bounded line, or undefined when nothing remains. */
function sentence(value: string): string | undefined {
  const line = utf8Prefix(flatten(value).trim(), 256);
  return line.length > 0 ? line : undefined;
}

/** Cut at a byte boundary without manufacturing a replacement character. */
export function utf8Prefix(text: string, budget: number): string {
  if (!Number.isSafeInteger(budget) || budget < 0) {
    throw new RangeError("UTF-8 budget must be a nonnegative safe integer");
  }
  if (utf8Bytes(text) <= budget) return text;
  // One UTF-16 code unit needs at least one UTF-8 byte. Encoding only this
  // bounded prefix avoids copying a huge rejected provider reply into feedback.
  let units = Math.min(text.length, budget);
  const last = text.charCodeAt(units - 1);
  if (units < text.length && last >= 0xd800 && last <= 0xdbff) units--;
  const bytes = Buffer.from(text.slice(0, units), "utf8");
  let end = Math.min(budget, bytes.length);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/** Greedy packing of bounded summaries, including their separating newlines. */
function pack(items: readonly string[], budget: number): string[][] {
  const groups: string[][] = [];
  let group: string[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = utf8Bytes(item);
    if (group.length > 0 && bytes + 1 + size > budget) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    bytes += size + (group.length > 0 ? 1 : 0);
    group.push(item);
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

const PLACEHOLDER = "(not summarized yet: zoom it)";
const PLACEHOLDER_BYTES = utf8Bytes(PLACEHOLDER);
const flatten = (text: string): string => text.replace(/\r\n|\r|\n/g, " ");

/** The last `budget` UTF-8 bytes of `text`, never starting inside a character. */
function utf8Suffix(text: string, budget: number): string {
  // One UTF-16 code unit needs at least one UTF-8 byte.
  let start = Math.max(0, text.length - budget);
  const first = text.charCodeAt(start);
  if (start > 0 && first >= 0xdc00 && first <= 0xdfff) start++;
  const bytes = Buffer.from(text.slice(start), "utf8");
  let cut = Math.max(0, bytes.length - budget);
  while (cut < bytes.length && (bytes[cut]! & 0xc0) === 0x80) cut++;
  return bytes.subarray(cut).toString("utf8");
}

/** The index in `text` where position `index` of `text.toLowerCase()` begins. */
function originalIndex(text: string, lower: string, index: number): number {
  if (lower.length === text.length) return index;
  let lowered = 0;
  for (let i = 0; i < text.length;) {
    if (lowered >= index) return i;
    const char = String.fromCodePoint(text.codePointAt(i)!);
    lowered += char.toLowerCase().length;
    i += char.length;
  }
  return text.length;
}

/** About SNIPPET_BYTES of `text` around `at`, on one line, with "…" where it was cut. */
function snippet(text: string, at: number): string {
  const head = utf8Suffix(text.slice(Math.max(0, at - SNIPPET_LEAD_BYTES), at), SNIPPET_LEAD_BYTES);
  const tailBudget = SNIPPET_BYTES - utf8Bytes(head);
  const tail = utf8Prefix(text.slice(at, at + tailBudget), tailBudget);
  const body = `${head}${tail}`.replace(/\s+/g, " ").trim();
  return `${at - head.length > 0 ? "…" : ""}${body}${at + tail.length < text.length ? "…" : ""}`;
}

/** A memory tool's own call record or a search or recall result: never a search hit. */
function memoryRecord(message: Message): boolean {
  if (message.kind === "tool") return MEMORY_TOOL_NAMES.some((name) => message.text.startsWith(`${name} {`));
  if (message.kind === "echo") return MEMORY_RESULT_MARKS.some((mark) => message.text.startsWith(mark));
  return false;
}

const chat = (lines: string[]): string => ["<chat>", ...lines, "</chat>"].join("\n");

function samePairs(
  a: ReadonlyArray<readonly [number, number]>,
  b: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (a.length !== b.length) return false;
  return a.every(([l, i], j) => l === b[j]![0] && i === b[j]![1]);
}

/** Whether the committed snapshot already equals the one about to be written. */
function sameSnapshot(saved: Store["viewSnapshot"], next: ViewSnapshot): boolean {
  if (!saved || !("compactor" in saved)) return false;
  return saved.length === next.length &&
    saved.compacting === next.compacting &&
    samePairs(saved.parts, next.parts) &&
    saved.compactor.length === next.compactor.length &&
    saved.compactor.compacting === next.compactor.compacting &&
    samePairs(saved.compactor.parts, next.compactor.parts);
}

function positive(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return result;
}

/**
 * An append-only binary summary tree with a live, never-split view. Store owns
 * durability; call close() before closing Store, even after a cancelled turn.
 *
 * Scheduling: a level-0 leaf is admitted while fewer than ADMISSION_WINDOW
 * admitted leaves are unbuilt. Higher nodes enter the merge queue when both
 * children are built, so out-of-order parents never wait on unrelated branches.
 * Provider failures pause new calls. One probe starts recovery, then successful
 * requests raise the limit in stages. Local failures still wait for an append.
 */
export class Memory {
  /** The size asked of the compressor, and the largest source kept word for word. */
  private readonly nodeBytes: number;
  /** The size accepted from it: a sixteenth more, because most misses are by a few bytes and a rewrite costs a call. */
  private readonly fitBytes: number;
  private readonly budget: number;
  private readonly target: number;
  private readonly compactionBudget: number;
  private readonly compactionTarget: number;
  private readonly pageBytes: number;
  /** Whole shortest candidates may exceed the target, but never this ceiling. */
  private readonly summaryLimit: number;
  /** Reduction groups hold at least two bounded summaries plus their separator. */
  private readonly reduceBytes: number;
  private readonly jobs: number;
  private readonly tries: number;
  private readonly report: (message: string) => void;
  private readonly onReady: MemoryOptions["onReady"];
  private readonly hint: MemoryOptions["hint"];
  private readonly hintTimeoutMs: number;
  private readonly rescue: MemoryOptions["rescue"];
  /** The latest `settle`. It is over once no waiter remains. */
  private wait: Wait = { summarize: undefined, left: 0, reserved: 0 };
  /** Requests sent to the stand-in, and leaves it completed, this process. */
  private rescueCalls = 0;
  private rescuedLeaves = 0;
  /** Running jobs that use the stand-in, by signal. They never probe or reopen the compressor. */
  private readonly rescues = new Map<AbortSignal, Rescue>();
  private readonly backoffClock: BackoffClock;
  private readonly backoffRandom: () => number;
  /** Present from the first provider failure until a successful probe. */
  private backoff?: { failures: number; until: number; probe?: AbortSignal };
  private cancelBackoffWake?: () => void;
  private jobLimit: number;
  private recoverySuccesses = 0;
  private view: ViewPart[] = [];
  private bytes = 0;
  private compacting = false;
  private compactor: Compactor = { length: 0, parts: [], bytes: 0, pending: true };
  private readonly busy = new Map<string, Job>();
  /** Non-provider failures awaiting the next append. */
  private readonly failed = new Map<string, ViewPart>();
  private failedLeaves = 0;
  private readonly reported = new Set<string>();
  /** Nodes committed as source-derived stand-ins after a terminal compressor refusal, this process. */
  private extractiveNodes = 0;
  /** Compressor calls this process, and the retries spent on heads and on length. */
  private compressorCalls = 0;
  private headRetries = 0;
  private lengthRetries = 0;
  private userRetries = 0;
  private readonly leaves: ViewPart[] = [];
  private readonly merges: ViewPart[] = [];
  private mergeHead = 0;
  private leafBurst = 0;
  private readonly queued = new Set<string>();
  /** Level-0 indexes below `frontier` are built or admitted. */
  private frontier = 0;
  /** Admitted leaves awaiting a successful view commit, including saved nodes whose commit failed. */
  private readonly unbuilt = new Set<number>();
  /** Includes committed leaves beyond the first gap, even on restart. */
  private builtLeaves = 0;
  private first = 0;
  private readonly waiters = new Set<(settled: boolean) => void>();
  private pumpQueued = false;
  private stopped = false;
  private closing: Promise<void> | undefined;
  /** Set by the first `appendAsync`; from then on the Store is written only asynchronously. */
  private asyncMode = false;

  constructor(
    readonly store: Store,
    private readonly summarize: Summarize,
    options: MemoryOptions = {},
  ) {
    this.nodeBytes = positive(options.nodeBytes, 512, "nodeBytes");
    this.fitBytes = this.nodeBytes + Math.floor(this.nodeBytes / 16);
    this.budget = positive(options.viewBytes, 128_000, "viewBytes");
    this.target = Math.max(1, Math.floor(this.budget / 2));
    this.compactionBudget = positive(options.compactionViewBytes, 32_000, "compactionViewBytes");
    this.compactionTarget = Math.max(1, Math.floor(this.compactionBudget / 2));
    this.pageBytes = positive(options.pageBytes, DEFAULT_PAGE_BYTES, "pageBytes");
    if (this.pageBytes < MIN_PAGE_BYTES || this.pageBytes > MAX_PAGE_BYTES) {
      throw new RangeError(`pageBytes must be between ${MIN_PAGE_BYTES} and ${MAX_PAGE_BYTES}`);
    }
    this.summaryLimit = Math.max(this.fitBytes, this.pageBytes);
    this.reduceBytes = 2 * this.summaryLimit + 1;
    this.jobs = positive(options.jobs, 8, "jobs");
    this.jobLimit = this.jobs;
    this.tries = positive(options.tries, 5, "tries");
    this.report = options.report ?? ((message) => console.error(message));
    this.onReady = options.onReady;
    this.hint = options.hint;
    this.hintTimeoutMs = positive(options.hintTimeoutMs, 2_000, "hintTimeoutMs");
    this.rescue = options.rescue;
    this.backoffClock = options.backoffClock ?? BACKOFF_CLOCK;
    this.backoffRandom = options.backoffRandom ?? Math.random;

    const snapshot = store.viewSnapshot;
    this.view = snapshot?.parts.map(([l, i]) => ({ l, i })) ?? [];
    this.compacting = snapshot?.compacting ?? false;
    // A crash can leave durable log records after the last view commit. Keep
    // its exact prefix; a missing snapshot is a one-time migration.
    for (let i = snapshot?.length ?? 0; i < store.messages.length; i++) {
      this.view.push({ l: 0, i });
    }
    // A legacy (version 1) snapshot has no compactor: it starts from the built prefix.
    const saved = snapshot && "compactor" in snapshot ? snapshot.compactor : undefined;
    const compactorParts = saved?.parts.map(([l, i]) => ({ l, i })) ?? [];
    this.compactor = {
      length: saved?.length ?? 0,
      parts: compactorParts,
      bytes: compactorParts.reduce((sum, part) => sum + (this.node(part)?.size ?? 0), 0),
      pending: saved?.compacting ?? true,
    };
    this.first = this.firstMissingAfterCommit();
    this.frontier = this.first;
    for (const node of store.nodes.values()) {
      if (node.l === 0) this.builtLeaves++;
      this.enqueueParent(node);
    }
    this.commit(this.view, snapshot?.version === 1, saved !== undefined && saved.length === this.first);
    this.schedulePump();
  }

  append(kind: Kind, text: string, date?: Date, metadata?: MessageMetadata): Message {
    if (this.stopped) throw new Error("Memory is closed");
    const message = this.store.append(kind, text, date, metadata);
    // This snapshot also retries failed view commits. Only missing nodes need another job.
    this.commit([...this.view, { l: 0, i: message.i }]);
    for (const part of this.failed.values()) {
      if (this.node(part)) this.recordCommit(part);
      else this.enqueue(part);
    }
    this.failed.clear();
    this.failedLeaves = 0;
    this.schedulePump();
    return message;
  }

  /**
   * Asynchronous twin of `append` for the live host path. The message is published and its view
   * snapshot planned synchronously, in the same order as `append`; only the durable writes wait,
   * so compression and coarsening stay deterministic. Resolves once the record and its snapshot
   * are durable. From the first call on, background node saves also use the Store's async path.
   */
  async appendAsync(kind: Kind, text: string, date?: Date, metadata?: MessageMetadata): Promise<Message> {
    if (this.stopped) throw new Error("Memory is closed");
    this.asyncMode = true;
    const pending = this.store.beginAppend(kind, text, date, metadata);
    // This snapshot also retries failed view commits. Only missing nodes need another job.
    const saved = this.commitAsync([...this.view, { l: 0, i: pending.message.i }]);
    for (const part of this.failed.values()) {
      if (this.node(part)) this.recordCommit(part);
      else this.enqueue(part);
    }
    this.failed.clear();
    this.failedLeaves = 0;
    this.schedulePump();
    await Promise.all([pending.durable, saved]);
    return pending.message;
  }

  /** A copied snapshot for browsing; callers cannot mutate the live tiling. */
  viewParts(): ReadonlyArray<ViewPart> {
    return this.view.map(({ l, i }) => ({ l, i }));
  }

  /**
   * Resolves true once every leaf is committed, or false on abort, a provider
   * pause that no stand-in model can cover, or when a failed branch cannot
   * progress until the next append.
   */
  settle(signal?: AbortSignal): Promise<boolean> {
    if (this.stopped || signal?.aborted) return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const finish = (value: boolean) => {
      this.waiters.delete(finish);
      signal?.removeEventListener("abort", abort);
      resolve(value);
      // While a stand-in served this wait, no probe ran: let one start now.
      if (this.backoff) this.schedulePump();
    };
    const abort = () => finish(false);
    this.waiters.add(finish);
    const summarize = this.rescue?.();
    this.wait = { summarize, left: summarize ? RESCUE_CALLS : 0, reserved: 0 };
    signal?.addEventListener("abort", abort, { once: true });
    // Even the first synchronous dispatch must see the waiting turn.
    this.pump();
    return promise;
  }

  render(): string {
    return chat(this.view.map((part) => this.renderPart(part)));
  }

  /**
   * View lines with their summary text, flattened to one line. Merged lines (n >= 2) only, unless `leaves`:
   * prefetch opens lines one level, which a single message cannot be; recall reads a single message directly.
   */
  viewLines(leaves = false): Array<{ readonly id: number; readonly n: number; readonly text: string }> {
    const lines: Array<{ readonly id: number; readonly n: number; readonly text: string }> = [];
    for (const part of this.view) {
      if (part.l === 0 && !leaves) continue;
      const node = this.node(part);
      if (!node) continue;
      const n = 2 ** part.l;
      lines.push({ id: part.i * n, n, text: flatten(node.text) });
    }
    return lines;
  }

  /** The built line id+n, flattened like `viewLines`; undefined for an invalid address or an unbuilt node. */
  lineAt(id: number, n: number): { readonly id: number; readonly n: number; readonly text: string } | undefined {
    const level = Math.log2(n);
    if (
      !Number.isSafeInteger(id) || id < 0 ||
      !Number.isSafeInteger(n) || n <= 0 || !Number.isInteger(level) || 2 ** level !== n ||
      id % n !== 0 || id > this.store.messages.length - n
    ) {
      return undefined;
    }
    const node = this.node({ l: level, i: id / n });
    return node ? { id, n, text: flatten(node.text) } : undefined;
  }

  /**
   * Stored messages whose text contains every whitespace-separated term of `query`, case-insensitively,
   * newest first. Memory tool call records and search/recall results are skipped. Invalid input throws RangeError.
   */
  search(query: string, options: SearchOptions = {}): SearchResult {
    const trimmed = typeof query === "string" ? query.trim() : "";
    if (trimmed.length === 0 || trimmed.length > SEARCH_QUERY_CHARS) {
      throw new RangeError(`search text must be 1 to ${SEARCH_QUERY_CHARS} characters`);
    }
    const terms = trimmed.toLowerCase().split(/\s+/);
    if (terms.length > SEARCH_TERMS) throw new RangeError(`search text must have at most ${SEARCH_TERMS} words`);
    const { kind, limit = SEARCH_LIMIT, before } = options;
    if (kind !== undefined && !(MESSAGE_KINDS as readonly string[]).includes(kind)) {
      throw new RangeError(`kind must be one of ${MESSAGE_KINDS.join(", ")}`);
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT) {
      throw new RangeError(`limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}`);
    }
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) {
      throw new RangeError("before must be a nonnegative safe integer");
    }
    const messages = this.store.messages;
    const hits: SearchHit[] = [];
    for (let id = Math.min(before ?? messages.length, messages.length) - 1; id >= 0; id--) {
      const message = messages[id]!;
      if ((kind !== undefined && message.kind !== kind) || memoryRecord(message)) continue;
      const lower = message.text.toLowerCase();
      if (!terms.every((term) => lower.includes(term))) continue;
      // One match past the limit proves older hits remain.
      if (hits.length === limit) return { hits, next: hits[hits.length - 1]!.id };
      const at = originalIndex(message.text, lower, lower.indexOf(terms[0]!));
      hits.push({ id, kind: message.kind, date: message.date, snippet: snippet(message.text, at) });
    }
    if (hits.length > 0) return { hits, next: null };
    const distinct = [...new Set(terms)];
    const bounded = kind !== undefined || before !== undefined;
    if (distinct.length < 2 && !bounded) return { hits, next: null };
    const counts = new Array<number>(distinct.length).fill(0);
    const bound = Math.min(before ?? messages.length, messages.length);
    for (let id = bound - 1; id >= 0; id--) {
      const message = messages[id]!;
      if ((kind !== undefined && message.kind !== kind) || memoryRecord(message)) continue;
      const lower = message.text.toLowerCase();
      distinct.forEach((term, k) => {
        if (lower.includes(term)) counts[k]!++;
      });
    }
    const result: { termCounts?: SearchResult["termCounts"]; termCountsUnfiltered?: SearchResult["termCountsUnfiltered"] } = {};
    if (distinct.length >= 2) result.termCounts = distinct.map((term, k) => ({ term, messages: counts[k]! }));
    // A filter that hid every hit is worth naming once: count each masked-out word over the whole chat.
    const masked = bounded ? distinct.map((_, k) => k).filter((k) => counts[k] === 0) : [];
    if (masked.length > 0) {
      const wide = new Array<number>(masked.length).fill(0);
      for (let id = messages.length - 1; id >= 0; id--) {
        const message = messages[id]!;
        if (memoryRecord(message)) continue;
        const lower = message.text.toLowerCase();
        masked.forEach((k, j) => {
          if (lower.includes(distinct[k]!)) wide[j]!++;
        });
      }
      const found = masked.flatMap((k, j) => (wide[j]! > 0 ? [{ term: distinct[k]!, messages: wide[j]! }] : []));
      if (found.length > 0) result.termCountsUnfiltered = found;
    }
    return { hits, next: null, ...result };
  }

  /** The lowest stored row id explicitly linked to this tool call, or undefined without a proven association. */
  private resultOf(id: number): number | undefined {
    const messages = this.store.messages;
    if (messages[id]?.kind !== "tool") return undefined;
    for (const message of messages) {
      if (message.metadata?.resultFor === id) return message.i;
    }
    return undefined;
  }

  /**
   * Stored message ids ranked against a natural-language question, best first, without a model. Terms are the
   * question's lowercased words (split on anything but letters and digits), deduplicated, of at least RANK_TERM_CHARS
   * characters. A message matches a term when its lowercased text contains it, as `search` matches. Over the scanned
   * messages (search's skips and `before` bound), each term weighs its BM25 inverse document frequency,
   * ln((N - df + 0.5) / (df + 0.5)), floored at 0, so a term in half the messages or more weighs nothing. A message
   * scores the sum of its matched terms' weights; only scores above 0 are ranked, and a tie goes to the newer message.
   * Invalid options throw RangeError.
   */
  rankMessages(question: string, options: RankOptions): number[] {
    const { limit, before } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT) {
      throw new RangeError(`limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}`);
    }
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) {
      throw new RangeError("before must be a nonnegative safe integer");
    }
    const terms = [...new Set(question.toLowerCase().split(/[^\p{L}\p{N}]+/u))].filter(
      (term) => [...term].length >= RANK_TERM_CHARS,
    );
    if (terms.length === 0) return [];
    const messages = this.store.messages;
    const df = new Array<number>(terms.length).fill(0);
    const matched: Array<{ readonly id: number; readonly terms: number[] }> = [];
    let scanned = 0;
    for (let id = 0; id < Math.min(before ?? messages.length, messages.length); id++) {
      const message = messages[id]!;
      if (memoryRecord(message)) continue;
      scanned++;
      const lower = message.text.toLowerCase();
      let found: number[] | undefined;
      for (let term = 0; term < terms.length; term++) {
        if (!lower.includes(terms[term]!)) continue;
        df[term]!++;
        (found ??= []).push(term);
      }
      if (found) matched.push({ id, terms: found });
    }
    const weight = df.map((count) => {
      const ratio = (scanned - count + 0.5) / (count + 0.5);
      return options.idf === "smoothed" ? Math.log(1 + ratio) : Math.max(0, Math.log(ratio));
    });
    return matched
      .map(({ id, terms: found }) => ({ id, score: found.reduce((sum, term) => sum + weight[term]!, 0) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.id - a.id)
      .slice(0, limit)
      .map((entry) => entry.id);
  }

  /**
   * n=1: a bounded page of the message's exact source bytes, with a cursor.
   * n>1: the 2^depth lines `depth` levels under the node; offset must be zero and depth at most log2(n).
   * Invalid addresses and unbuilt lines throw RangeError.
   */
  zoom(id: number, n: number, offset = 0, depth = 1): ZoomPage {
    const length = this.store.messages.length;
    const level = Math.log2(n);
    if (
      !Number.isSafeInteger(id) || id < 0 ||
      !Number.isSafeInteger(n) || n <= 0 || 2 ** level !== n || !Number.isInteger(level) ||
      id % n !== 0 || id > length - n
    ) {
      throw new RangeError(`No line ${id}+${n}.${this.zoomAdvice(id, n)}`);
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError("offset must be a nonnegative safe integer");
    }
    if (!Number.isSafeInteger(depth) || depth < 1 || depth > MAX_ZOOM_DEPTH) {
      throw new RangeError(`depth must be an integer from 1 to ${MAX_ZOOM_DEPTH}`);
    }
    if (n === 1) {
      if (depth !== 1) throw new RangeError("depth applies only to zoom with n > 1");
      const page = this.store.readMessagePage(id, offset);
      const result = this.resultOf(id);
      return {
        text: page.text,
        next: page.next,
        totalBytes: page.totalBytes,
        offset: page.offset,
        ...(result === undefined ? {} : { result }),
      };
    }
    if (offset !== 0) throw new RangeError("offset applies only to single-message zoom");
    if (depth > level) throw new RangeError(`depth ${depth} exceeds the ${level} levels under line ${id}+${n}`);
    const width = 2 ** depth;
    const parts: ViewPart[] = [];
    for (let k = 0; k < width; k++) parts.push({ l: level - depth, i: (id / n) * width + k });
    if (parts.some((part) => !this.node(part))) {
      throw new RangeError(`No line ${id}+${n}. That line is not summarized yet; zoom(id, 1) opens one message.`);
    }
    const text = parts.map((part) => this.renderPart(part)).join("\n");
    return { text, next: null, totalBytes: utf8Bytes(text), offset: 0 };
  }

  /**
   * One bounded sentence after a `No line id+n` error, naming an address that works: the aligned multiple of n, the
   * last line of that length, or `zoom(id, 1)` for one message. Empty when nothing more can be said.
   */
  private zoomAdvice(id: number, n: number): string {
    const length = this.store.messages.length;
    if (!Number.isSafeInteger(n) || n <= 0 || (n & (n - 1)) !== 0) return " n must be a power of two.";
    if (!Number.isSafeInteger(id) || id < 0) return " Message ids are nonnegative integers, as in the view.";
    if (n > length) {
      return length === 0
        ? " This chat holds no messages yet."
        : ` This chat holds ${length} messages, fewer than ${n}; zoom(id, 1) opens one message.`;
    }
    const hints: string[] = [];
    const lastStart = Math.floor((length - n) / n) * n;
    const aligned = Math.min(Math.floor(id / n) * n, lastStart);
    if (n > 1 && aligned !== id && aligned >= 0) hints.push(`zoom(${aligned}, ${n}) for the aligned line`);
    if (n > 1 && id < length) hints.push(`zoom(${id}, 1) for one message`);
    if (n === 1) hints.push(`zoom(${Math.min(id, length - 1)}, 1) for the newest message`);
    return hints.length === 0 ? ` This chat holds ${length} messages.` : ` Try ${hints.join(", or ")}.`;
  }

  date(id: number): string {
    if (!Number.isSafeInteger(id) || id < 0 || id >= this.store.messages.length) {
      return `No message ${id}.`;
    }
    return new Date(this.store.messages[id]!.date).toLocaleString();
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopped = true;
    this.clearBackoffWake();
    this.backoff = undefined;
    this.wake(false);
    const jobs = [...this.busy.values()];
    // Assign before aborting: an abort listener may synchronously call close.
    this.closing = Promise.all(jobs.map((job) => job.done)).then(() => undefined);
    for (const job of jobs) job.controller.abort();
    return this.closing;
  }

  /** A snapshot of what a turn needs. Optional merges never block a complete view. */
  readiness(): MemoryReadiness {
    const missingLeaves = this.store.messages.length - this.builtLeaves;
    const capacity = this.capacity();
    const state = missingLeaves === 0 ? "ready"
      : this.failedLeaves > 0 || this.stopped ? "local-failure"
      : capacity === 0 ? "provider-unavailable" : "catching-up";
    return {
      state, missingLeaves, queuedMerges: this.merges.length - this.mergeHead,
      ...(missingLeaves === 0 ? {} : { oldestMissing: this.first }),
      capacity,
    };
  }

  status(): {
    messages: number;
    nodes: number;
    pending: number;
    backoffMs: number;
    viewBytes: number;
    parts: number;
    extractive: number;
    compressorCalls: number;
    headRetries: number;
    lengthRetries: number;
    userRetries: number;
    rescueCalls: number;
    rescuedLeaves: number;
  } {
    return {
      messages: this.store.messages.length,
      nodes: this.store.nodes.size,
      pending: this.busy.size,
      backoffMs: this.backoffRemaining(),
      viewBytes: this.bytes,
      parts: this.view.length,
      extractive: this.extractiveNodes,
      compressorCalls: this.compressorCalls,
      headRetries: this.headRetries,
      lengthRetries: this.lengthRetries,
      userRetries: this.userRetries,
      rescueCalls: this.rescueCalls,
      rescuedLeaves: this.rescuedLeaves,
    };
  }

  private node(part: ViewPart): TreeNode | undefined {
    return this.store.nodes.get(nodeKey(part.l, part.i));
  }

  private renderPart(part: ViewPart): string {
    const n = 2 ** part.l;
    return `${part.i * n}+${n}|${flatten(this.node(part)?.text ?? PLACEHOLDER)}`;
  }

  private size(parts: readonly ViewPart[]): number {
    let bytes = 0;
    for (const part of parts) bytes += this.node(part)?.size ?? PLACEHOLDER_BYTES;
    return bytes;
  }

  /** Merge oldest equal-due siblings. Age is measured at exclusive `end` from
   * the pair's LAST message, not its first: at T=10, 8+1|9+1 precedes 0+4|4+4. */
  private coarsen(parts: ViewPart[], bytes: number, target: number, end: number): number {
    while (bytes > target) {
      let best = -1;
      let due = -1;
      let parent: TreeNode | undefined;
      for (let j = 0; j + 1 < parts.length; j++) {
        const a = parts[j]!;
        const b = parts[j + 1]!;
        if (a.l !== b.l || a.i % 2 !== 0 || b.i !== a.i + 1) continue;
        const candidate = this.store.nodes.get(nodeKey(a.l + 1, a.i / 2));
        if (!candidate) continue;
        const width = 2 ** a.l;
        const age = (end - ((a.i + 2) * width - 1)) / width;
        if (age > due) {
          best = j;
          due = age;
          parent = candidate;
        }
      }
      if (best < 0 || !parent) break;
      bytes += parent.size - this.node(parts[best]!)!.size - this.node(parts[best + 1]!)!.size;
      parts.splice(best, 2, { l: parent.l, i: parent.i });
    }
    return bytes;
  }

  /** A job can close only its own gap. An append can also close gaps left by failed view commits. */
  private firstMissingAfterCommit(background?: ViewPart): number {
    let first = this.first;
    while (first < this.store.messages.length) {
      const key = nodeKey(0, first);
      if (!this.store.nodes.has(key)) break;
      if (this.unbuilt.has(first)) {
        const committing = background ? background.l === 0 && background.i === first : this.failed.has(key);
        if (!committing) break;
      }
      first++;
    }
    return first;
  }

  /**
   * Publishes a main tiling and the compactor derived from it. Both are durable
   * in one snapshot before any of them becomes the live state. A `background` commit (a node completed, no new
   * message) publishes merges only when they bring the view down to its target in one go; otherwise the tiling
   * stays as it is until the next append, so the lines before the tail stay byte-identical between turns.
   */
  private commit(proposed: ViewPart[], preserveMain = false, preserveCompactor = false, background?: ViewPart): void {
    const plan = this.planCommit(proposed, preserveMain, preserveCompactor, background);
    if (!sameSnapshot(this.store.viewSnapshot, plan.next)) this.store.saveView(plan.next);
    this.applyCommit(plan);
  }

  /**
   * Asynchronous twin of `commit` for the live path. The tiling becomes the live
   * state immediately (so concurrent commits plan from the same order they are
   * written in), and the snapshot is saved through the Store's coalesced async
   * writer; a failed write fails the Store closed, so no later write can follow it.
   */
  private async commitAsync(proposed: ViewPart[], preserveMain = false, preserveCompactor = false, background?: ViewPart): Promise<void> {
    const plan = this.planCommit(proposed, preserveMain, preserveCompactor, background);
    this.applyCommit(plan);
    await this.store.saveViewAsync(plan.next);
  }

  private planCommit(proposed: ViewPart[], preserveMain = false, preserveCompactor = false, background?: ViewPart): CommitPlan {
    const length = this.store.messages.length;
    let bytes = this.size(proposed);
    let view = proposed;
    let compacting = this.compacting || (!preserveMain && bytes > this.budget);
    let merged = false;
    if (compacting && !preserveMain) {
      view = proposed.slice();
      const count = view.length;
      bytes = this.coarsen(view, bytes, this.target, length);
      merged = view.length !== count;
      compacting = bytes > this.target;
      if (background && merged && compacting) {
        view = proposed;
        bytes = this.size(proposed);
        merged = false;
      }
    }
    const first = this.firstMissingAfterCommit(background);
    // Restore an unchanged compactor exactly, including its pending latch. A
    // merely available parent is not an event that may rewrite a saved prefix.
    const compactor = preserveCompactor && !merged
      ? this.compactor
      : this.advance(this.compactor, view, merged, first);
    const next: ViewSnapshot = {
      version: 2,
      length,
      parts: view.map(({ l, i }) => [l, i] as const),
      compacting,
      compactor: {
        length: compactor.length,
        parts: compactor.parts.map(({ l, i }) => [l, i] as const),
        compacting: compactor.pending,
      },
    };
    return { next, first, view, bytes, compacting, compactor };
  }

  private applyCommit(plan: CommitPlan): void {
    this.first = plan.first;
    this.view = plan.view;
    this.bytes = plan.bytes;
    this.compacting = plan.compacting;
    this.compactor = plan.compactor;
  }

  /** Extends the built-prefix compactor from `previous`; pure except for node reads. */
  private advance(previous: Compactor, view: readonly ViewPart[], reset: boolean, first: number): Compactor {
    const next: Compactor = reset
      ? { length: 0, parts: [], bytes: 0, pending: true }
      : { length: previous.length, parts: previous.parts.slice(), bytes: previous.bytes, pending: previous.pending };
    for (const part of view) {
      const width = 2 ** part.l;
      const end = (part.i + 1) * width;
      if (end <= next.length) continue;
      if (end > first) break;
      const node = this.node(part);
      if (!node) break;
      next.parts.push(part);
      next.length = end;
      next.bytes += node.size;
    }
    if (next.bytes > this.compactionBudget) next.pending = true;
    if (next.pending) {
      next.bytes = this.coarsen(next.parts, next.bytes, this.compactionTarget, next.length);
      next.pending = next.bytes > this.compactionTarget;
    }
    return next;
  }

  private wake(settled: boolean): void {
    for (const finish of this.waiters) finish(settled);
  }

  private context(end: number): string {
    const lines: string[] = [];
    // Coarsening can stall on an unfinished parent. Bound the actual context
    // envelope too, without removing any bytes from the node's own source.
    let bytes = utf8Bytes("<chat>\n</chat>");
    const limit = this.compactionBudget + 4_096;
    for (const part of this.compactor.parts) {
      // A coarse line that straddles the request boundary contains future
      // messages too. Omit it, rather than leaking those messages as context.
      if ((part.i + 1) * 2 ** part.l > end) break;
      const node = this.node(part);
      if (!node) break;
      const line = this.renderPart(part);
      const size = utf8Bytes(line) + 1;
      if (bytes + size > limit) break;
      lines.push(line);
      bytes += size;
    }
    return chat(lines);
  }

  private enqueue(part: ViewPart): void {
    const key = nodeKey(part.l, part.i);
    if (this.queued.has(key) || this.busy.has(key) || this.store.nodes.has(key)) return;
    this.queued.add(key);
    if (part.l === 0) this.leaves.push(part);
    else this.merges.push(part);
  }

  /** Alternate in the background. A waiting turn can pass a merge by at most one admission window. */
  private dequeue(): ViewPart {
    const hasMerge = this.mergeHead < this.merges.length;
    const burst = this.waiters.size > 0 ? ADMISSION_WINDOW : 1;
    if (this.leaves.length > 0 && (!hasMerge || this.leafBurst < burst)) {
      if (hasMerge) this.leafBurst++;
      return this.leaves.shift()!; // At most ADMISSION_WINDOW entries.
    }
    this.leafBurst = 0;
    const part = this.merges[this.mergeHead++]!;
    if (this.mergeHead === this.merges.length) {
      this.merges.length = 0;
      this.mergeHead = 0;
    } else if (this.mergeHead >= 1024 && this.mergeHead * 2 >= this.merges.length) {
      this.merges.splice(0, this.mergeHead);
      this.mergeHead = 0;
    }
    return part;
  }

  /** Once both children of `part` exist, their parent becomes ready. */
  private enqueueParent(part: ViewPart): void {
    const sibling = part.i % 2 === 0 ? part.i + 1 : part.i - 1;
    if (!this.store.nodes.has(nodeKey(part.l, sibling))) return;
    this.enqueue({ l: part.l + 1, i: Math.floor(part.i / 2) });
  }

  /** Admits level-0 leaves while fewer than ADMISSION_WINDOW admitted leaves are unbuilt. */
  private admit(): void {
    const length = this.store.messages.length;
    while (this.frontier < length && this.unbuilt.size < ADMISSION_WINDOW) {
      const i = this.frontier++;
      if (this.store.nodes.has(nodeKey(0, i))) continue;
      this.unbuilt.add(i);
      this.enqueue({ l: 0, i });
    }
  }

  private schedulePump(): void {
    if (this.pumpQueued || this.stopped) return;
    this.pumpQueued = true;
    queueMicrotask(() => {
      this.pumpQueued = false;
      this.pump();
    });
  }

  private capacity(remaining = this.backoffRemaining()): number {
    return this.stopped || remaining > 0 ? 0 : this.jobLimit;
  }

  private pump(): void {
    if (this.stopped) return;
    this.admit();
    const remaining = this.backoffRemaining();
    if (remaining > 0) {
      this.cancelBackoffWake ??= this.backoffClock.schedule(() => {
        this.cancelBackoffWake = undefined;
        this.pump();
      }, remaining);
    } else {
      this.clearBackoffWake();
    }
    if (this.backoff && this.waiters.size > 0) this.launchRescues(this.wait);
    // A turn that the stand-in is serving does not also probe the failing provider.
    if (!this.backoff || this.waiters.size === 0 || this.rescues.size === 0) {
      // Drain older in-flight compressor jobs before the probe, even if the deadline has passed.
      const cap = this.capacity(remaining);
      while (this.busy.size < this.jobs && this.busy.size - this.rescues.size < cap && this.queued.size > 0) {
        this.launch(this.dequeue());
      }
    }
    if (this.waiters.size > 0) {
      // Let independent leaves finish after a local failure, but never wait on optional merges alone.
      if (this.builtLeaves === this.store.messages.length) this.wake(true);
      else if (this.failedLeaves === this.unbuilt.size) this.wake(false);
      else if (remaining > 0 && this.rescues.size === 0) {
        // A leaf still in flight at the compressor may fail and come back for the stand-in.
        const inFlight = this.unbuilt.size - this.failedLeaves - this.leaves.length;
        if (this.wait.left === 0 || inFlight === 0) this.wake(false);
      }
    }
  }

  /**
   * Starts the waiting turn's leaves during a provider pause. Each is promised the calls its pages need before it
   * starts: partial summaries are not kept, so leaves that shared too few calls would all stop unfinished. A leaf
   * that needs no call starts even without a stand-in.
   */
  private launchRescues(wait: Wait): void {
    for (let at = 0; at < this.leaves.length && this.busy.size < this.jobs;) {
      const part = this.leaves[at]!;
      const message = this.store.messages[part.i]!;
      const bytes = utf8Bytes(message.kind) + 2 + utf8Bytes(message.text);
      // One call per page, one to reduce them, and room for two shortening retries: a stopped leaf wastes all its calls.
      const promised = bytes <= this.nodeBytes ? 0 : bytes <= this.pageBytes ? 1 : Math.ceil(bytes / this.pageBytes) + 3;
      if (promised > Math.max(0, wait.left - wait.reserved)) {
        at++;
        continue;
      }
      this.leaves.splice(at, 1);
      this.launch(part, { wait, promised, sent: false });
    }
  }

  private launch(part: ViewPart, rescue?: Rescue): void {
    const key = nodeKey(part.l, part.i);
    this.queued.delete(key);
    if (!this.store.nodes.has(key) && !this.busy.has(key)) this.start(part, key, rescue);
  }

  private start(part: ViewPart, key: string, rescue: Rescue | undefined): void {
    const controller = new AbortController();
    if (rescue) {
      rescue.wait.reserved += rescue.promised;
      this.rescues.set(controller.signal, rescue);
    } else if (this.backoff) this.backoff.probe = controller.signal;
    // Defer build until job.done is published: providers may call close during
    // their synchronous preamble, and close must await their actual promise.
    const work = Promise.resolve().then(() => this.build(part, controller.signal));
    let failure: { error: unknown } | undefined;
    const job: Job = {
      controller,
      done: work.then(
        () => undefined,
        (error: unknown) => {
          failure = { error };
        },
      ).finally(() => {
        // Release the slot and record the failure in one synchronous step, so no
        // append can observe the key as both busy and failed.
        this.busy.delete(key);
        if (rescue) {
          rescue.wait.reserved -= rescue.promised;
          this.rescues.delete(controller.signal);
          if (!failure && rescue.sent) this.rescuedLeaves++;
        }
        if (failure && !this.stopped && !controller.signal.aborted) this.fail(part, failure.error);
        this.pump();
      }),
    };
    this.busy.set(key, job);
  }

  private fail(part: ViewPart, error: unknown): void {
    if (error === RETRY_AFTER_BACKOFF) {
      this.enqueue(part);
      return;
    }
    const key = nodeKey(part.l, part.i);
    this.failed.set(key, part);
    if (part.l === 0) this.failedLeaves++;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    const width = 2 ** part.l;
    this.notify(`OptChat compaction failed at ${part.i * width}+${width}; retrying on the next appended message: ${failureDetail(error)}`);
  }

  private notify(message: string): void {
    observe(() => this.report(message));
  }

  private backoffRemaining(): number {
    return this.backoff ? Math.max(0, Math.ceil(this.backoff.until - this.backoffClock.now())) : 0;
  }

  private clearBackoffWake(): void {
    this.cancelBackoffWake?.();
    this.cancelBackoffWake = undefined;
  }

  private pauseCompressor(error: unknown): void {
    const previous = this.backoff;
    const failures = Math.min(BACKOFF_MAX_FAILURES, (previous?.failures ?? 0) + 1);
    const exponential = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
    // Jitter across the top 20% of the interval, including at the ceiling.
    const jittered = exponential * (0.8 + 0.2 * this.backoffRandom());
    const hint = error instanceof CompressorProviderError ? error.retryAfterMs : undefined;
    // Still allow a probe during a multi-hour provider limit or after early recovery.
    const providerDelay = hint !== undefined && Number.isFinite(hint) ? Math.min(hint, RETRY_AFTER_MAX_MS) : 0;
    const delay = Math.ceil(Math.max(jittered, providerDelay));
    const until = Math.max(previous?.until ?? 0, this.backoffClock.now() + delay);
    if (until !== previous?.until) this.clearBackoffWake();
    this.backoff = { failures, until };
    this.jobLimit = 1;
    this.recoverySuccesses = 0;
    if (!previous) {
      this.notify(`OptChat compaction paused for at least ${delay / 1_000} s: ${failureDetail(error)}`);
    }
  }

  /** A failed stand-in leaf halves what its wait may still send, so a stand-in that is down too stops soon. */
  private chargeFailure(wait: Wait, error: unknown): void {
    if (wait.left === 0) return;
    wait.left = Math.floor(wait.left / 2);
    if (wait.left === 0 && wait === this.wait && this.waiters.size > 0) {
      this.notify(`OptChat stand-in summaries stopped for this turn: ${failureDetail(error)}`);
    }
  }

  private async callRescuer(rescue: Rescue, request: CompactionRequest, signal: AbortSignal): Promise<string> {
    const { wait } = rescue;
    // A shortening retry was not promised: it may only use calls that no other running leaf needs.
    const free = rescue.promised > 0 ? wait.left : wait.left - wait.reserved;
    if (!wait.summarize || free <= 0 || wait !== this.wait || this.waiters.size === 0) throw RETRY_AFTER_BACKOFF;
    if (rescue.promised > 0) {
      rescue.promised--;
      wait.reserved--;
    }
    wait.left--;
    let sent = false;
    return wait.summarize(request, signal, () => {
      // Admission, a cache lease or a provider SDK's own retry can reach this long after the turn stopped waiting.
      if (this.stopped || signal.aborted || wait !== this.wait || this.waiters.size === 0) return false;
      // The first request was charged above; a further one may only use calls that no other running leaf needs.
      if (sent) {
        if (wait.left - wait.reserved <= 0) return false;
        wait.left--;
      }
      sent = true;
      rescue.sent = true;
      this.rescueCalls++;
      return true;
    });
  }

  private async callCompressor(request: CompactionRequest, signal: AbortSignal): Promise<string> {
    const rescue = this.rescues.get(signal);
    if (rescue) return this.callRescuer(rescue, request, signal);
    // A page or validation retry from an older job must not send during the
    // pause, or take the probe slot after the deadline. Retry the whole node.
    if (this.backoff && this.backoff.probe !== signal) throw RETRY_AFTER_BACKOFF;
    const sentAtLimit = this.jobLimit;
    this.compressorCalls++;
    let reply: string;
    try {
      reply = await this.summarize(request, signal);
    } catch (error) {
      if (this.stopped || signal.aborted || error instanceof CompressorRefusedError || error instanceof CompressorLocalError ||
          (error instanceof Error && error.name === "AbortError")) throw error;
      this.pauseCompressor(error);
      throw RETRY_AFTER_BACKOFF;
    }
    // Old calls drain before a probe. A reply from a smaller window also cannot
    // count toward the next step. Only actual provider calls earn capacity.
    if (this.stopped || signal.aborted || (this.backoff && this.backoff.probe !== signal)) return reply;
    this.backoff = undefined;
    if (sentAtLimit === this.jobLimit && this.jobLimit < this.jobs && ++this.recoverySuccesses >= this.jobLimit) {
      this.jobLimit = this.jobLimit >= 4 ? this.jobs : Math.min(this.jobs, this.jobLimit * 2);
      this.recoverySuccesses = 0;
      this.schedulePump();
    }
    return reply;
  }

  private async build(part: ViewPart, signal: AbortSignal): Promise<void> {
    if (this.stopped || signal.aborted || this.store.nodes.has(nodeKey(part.l, part.i))) return;
    let source: string;
    let left: TreeNode | undefined;
    let right: TreeNode | undefined;
    if (part.l === 0) {
      const message = this.store.messages[part.i]!;
      source = `${message.kind}: ${message.text}`;
    } else {
      left = this.store.nodes.get(nodeKey(part.l - 1, part.i * 2))!;
      right = this.store.nodes.get(nodeKey(part.l - 1, part.i * 2 + 1))!;
      source = `${left.text}\n${right.text}`;
    }
    let text = source;
    let degraded = false;
    if (utf8Bytes(source) > this.nodeBytes) {
      const input = left && right ? `${flatten(left.text)}\n${flatten(right.text)}` : source;
      let summary: string | undefined;
      try {
        summary = await this.summarizeLong(part, input, signal);
      } catch (error) {
        const rescue = this.rescues.get(signal);
        if (rescue && error !== RETRY_AFTER_BACKOFF && !this.stopped && !signal.aborted) {
          // Nothing a stand-in does wrong is the compressor's failure: the leaf stays queued for either of them.
          this.chargeFailure(rescue.wait, error);
          throw RETRY_AFTER_BACKOFF;
        }
        // Only a terminal compressor refusal becomes a stand-in.
        if (!(error instanceof CompressorRefusedError) || this.stopped || signal.aborted) throw error;
        summary = this.extractive(part, left, right);
        degraded = true;
      }
      if (summary === undefined) return;
      text = summary;
    }
    if (this.stopped || signal.aborted) return;
    const node = { l: part.l, i: part.i, text, size: utf8Bytes(text) };
    if (this.asyncMode) {
      // Publish the node and plan the snapshot synchronously, exactly as the synchronous path
      // does, so compression order and coarsening stay deterministic; only the durable writes
      // are deferred. The snapshot write is queued after the node write on the same FIFO, and
      // the job finishes once both are durable, so a settled job leaves no pending write. A
      // failed write fails the Store closed and is reported here.
      const written = this.store.saveNodeAsync(node);
      if (degraded) {
        this.extractiveNodes++;
        this.reportExtractive(part);
      }
      this.enqueueParent(part);
      const saved = this.commitAsync(this.view, false, false, part);
      this.recordCommit(part);
      const reportFailure = (error: unknown) => {
        if (!this.stopped) {
          this.notify(`OptChat compaction write failed at ${part.i * 2 ** part.l}+${2 ** part.l}: ${failureDetail(error)}`);
        }
      };
      try {
        await Promise.all([written, saved]);
      } catch (error) {
        reportFailure(error);
      }
      return;
    }
    this.store.saveNode(node);
    if (degraded) {
      this.extractiveNodes++;
      this.reportExtractive(part);
    }
    this.enqueueParent(part);
    this.commit(this.view, false, false, part);
    this.recordCommit(part);
  }

  private recordCommit(part: ViewPart): void {
    this.reported.delete(nodeKey(part.l, part.i));
    if (part.l !== 0 || !this.unbuilt.delete(part.i)) return;
    this.builtLeaves++;
    if (this.builtLeaves === this.store.messages.length && !this.stopped && this.onReady) {
      observe(this.onReady);
    }
  }

  /**
   * Summarizes an over-long node. Every page of the input is summarized, then
   * summaries are reduced in bounded groups until one final line remains. The
   * result is returned only when complete; undefined means cancelled.
   */
  private async summarizeLong(part: ViewPart, input: string, signal: AbortSignal): Promise<string | undefined> {
    const width = 2 ** part.l;
    const start = part.i * width;
    const end = part.l === 0 ? part.i : (part.i + 1) * width;
    const context = this.context(end);
    const half = width / 2;
    const own = { lo: start, hi: end - (part.l === 0 ? 0 : 1) };
    const kind = part.l === 0 ? this.store.messages[part.i]!.kind : undefined;
    // Partial summaries are never stored, so only the final line of a leaf takes its kind from code.
    const partial: NodeInfo = { node: part.l === 0 ? "leaf" : "merge", user: this.hasUser(start, end - (part.l === 0 ? 0 : 1)) };
    const final: NodeInfo = kind === undefined ? partial : { ...partial, kind };
    // Only a level-0 leaf that reaches this path is non-free: merges and verbatim nodes never ask for a hint.
    const hint = part.l === 0 ? await this.hintFor(part.i, signal) : undefined;
    if (this.stopped || signal.aborted) return undefined;
    const task = part.l === 0
      ? `compress message ${start}`
      : `merge lines ${start}+${half} and ${start + half}+${half}, adjacent,`;
    const details = part.l === 0
      ? (hint === undefined ? "" : `${hint}\n`)
      : `<chat> may hold their messages, ${start} to ${end - 1}, in more detail: take details\nof them from there too.\n`;
    const leaf = (body: string): string =>
      `Compaction: ${task} into one line of at most ${this.nodeBytes} bytes\n${this.ruler()}\n${RULER}\n${details}<input>\n${body}\n</input>`;

    const sourceBytes = utf8Bytes(input);
    if (sourceBytes <= this.pageBytes) {
      if (part.l > 0) final.mergeSample = { sourceBytes, level: part.l, limitBytes: this.nodeBytes };
      return this.compact(context, leaf(input), own, signal, final);
    }

    // Pages are exact UTF-8 slices of the input; only bounded partial summaries
    // are retained, never the page strings themselves.
    const summaries: string[] = [];
    let offset: number | null = 0;
    let pageNumber = 0;
    while (offset !== null) {
      if (this.stopped || signal.aborted) return undefined;
      const page = readTextPage(input, offset, this.pageBytes);
      const reply = await this.compact(
        context,
        `Compaction: ${task}, part ${++pageNumber}, source bytes ${page.offset} to ${page.next ?? page.totalBytes} of ${page.totalBytes}, into one line of at most ${this.nodeBytes} bytes. Other parts are summarized separately: keep only what this part states.\n${this.ruler()}\n${RULER}\n${details}<input>\n${page.text}\n</input>`,
        own,
        signal,
        partial,
      );
      if (reply === undefined) return undefined;
      summaries.push(reply);
      offset = page.next;
    }

    let items = summaries;
    while (items.length > 1) {
      const groups = pack(items, this.reduceBytes);
      if (groups.length === 1) {
        return this.compact(
          context,
          leaf(`Ordered partial summaries of the complete input:\n${items.join("\n")}`),
          own,
          signal,
          final,
        );
      }
      const next: string[] = [];
      for (const group of groups) {
        if (group.length === 1) {
          next.push(group[0]!);
          continue;
        }
        const merged = await this.compact(
          context,
          `Compaction: ${task}; merge these ${group.length} ordered partial summaries of the complete input into one line of at most ${this.nodeBytes} bytes\n${this.ruler()}\n${RULER}\n<input>\n${group.join("\n")}\n</input>`,
          own,
          signal,
          partial,
        );
        if (merged === undefined) return undefined;
        next.push(merged);
      }
      // Each group's first two items always fit, so every round shrinks the list.
      items = next;
    }
    return items[0];
  }

  /** Whether any message from `lo` to `hi`, inclusive, was written by the user. */
  private hasUser(lo: number, hi: number): boolean {
    for (let i = lo; i <= hi && i < this.store.messages.length; i++) {
      if (this.store.messages[i]!.kind === "user") return true;
    }
    return false;
  }

  /**
   * The hint sentence for leaf `i`, or undefined. Bounded by `hintTimeoutMs` and by the job's signal; any
   * failure, timeout or cancellation yields no hint, and the leaf is compacted exactly as without one.
   */
  private async hintFor(i: number, parent: AbortSignal): Promise<string | undefined> {
    const hint = this.hint;
    if (!hint || parent.aborted) return undefined;
    const message = this.store.messages[i]!;
    const source = { kind: message.kind, text: message.text };
    const controller = new AbortController();
    const { promise: bound, resolve } = Promise.withResolvers<undefined>();
    const giveUp = () => {
      controller.abort();
      resolve(undefined);
    };
    const timer = setTimeout(giveUp, this.hintTimeoutMs);
    parent.addEventListener("abort", giveUp, { once: true });
    try {
      const value = await Promise.race([
        Promise.resolve().then(() => hint(source, controller.signal)).catch(() => undefined),
        bound,
      ]);
      return typeof value === "string" ? sentence(value) : undefined;
    } finally {
      clearTimeout(timer);
      parent.removeEventListener("abort", giveUp);
    }
  }

  /**
   * Source-derived stand-in for a node the compressor refused everywhere: a marked
   * excerpt of its source within the node budget. A merge keeps both children,
   * sharing the room between them. The original messages remain zoomable.
   */
  private extractive(part: ViewPart, left: TreeNode | undefined, right: TreeNode | undefined): string {
    if (!left || !right) {
      return utf8Prefix(`${EXTRACTIVE_MARK}${flatten(this.store.messages[part.i]!.text)}`, this.nodeBytes);
    }
    const first = flatten(left.text);
    const second = flatten(right.text);
    const room = Math.max(0, this.nodeBytes - utf8Bytes(EXTRACTIVE_MARK) - utf8Bytes(EXTRACTIVE_JOIN));
    const secondBytes = Math.min(utf8Bytes(second), room - Math.min(utf8Bytes(first), Math.floor(room / 2)));
    const firstBytes = Math.min(utf8Bytes(first), room - secondBytes);
    return utf8Prefix(
      `${EXTRACTIVE_MARK}${utf8Prefix(first, firstBytes)}${EXTRACTIVE_JOIN}${utf8Prefix(second, secondBytes)}`,
      this.nodeBytes,
    );
  }

  private reportExtractive(part: ViewPart): void {
    const width = 2 ** part.l;
    this.notify(`unsummarized at ${part.i * width}+${width}: the compressor refused it; stored a marked source excerpt (zoom returns the originals)`);
  }

  /**
   * At most `tries` calls (five by default). A reply over `fitBytes` or one that opens
   * with a forbidden head (including one naming the task's own ids, `own`) is
   * retried with one bounded feedback turn. The first
   * clean fitting reply wins; otherwise the first fitting headed reply with its
   * heads cut (kept whole when nothing but heads remains), else the shortest
   * whole reply. Replies beyond the safety ceiling are never stored or
   * replayed in full. If no whole candidate fits that ceiling, fail rather than
   * truncate content. Only forbidden heads are ever cut; summary text is never rewritten.
   * A reply opening with the reserved stand-in marker (after its heads) is never
   * a candidate: it is retried like a head, and when no other candidate is left
   * the compaction is refused, so the caller stores a marked source excerpt.
   * A user speaker header on a node whose messages include none from the user is
   * also excluded from candidates, never stripped or rewritten into a claim. The
   * final line of a leaf opens with its message kind, made by code: that prefix
   * counts in the byte limit, and a different leading label is replaced by it.
   */
  private async compact(
    context: string,
    instruction: string,
    own: { lo: number; hi: number },
    signal: AbortSignal,
    info: NodeInfo,
  ): Promise<string | undefined> {
    let feedback: CompactionRequest["feedback"] = [];
    let flawed: string | undefined;
    let shortest: { text: string; size: number } | undefined;
    let refused = false;
    let retry: CompactionRetry | null = null;
    let overlong = 0;
    for (let attempt = 0; attempt < this.tries; attempt++) {
      if (this.stopped || signal.aborted) return undefined;
      const meta: CompactionRequest["meta"] = { node: info.node, attempt: attempt + 1, retry };
      const request: CompactionRequest = { context, instruction, feedback, meta };
      if (attempt === 0 && info.mergeSample) request.mergeSample = info.mergeSample;
      const reply = (await this.callCompressor(request, signal)).trim();
      if (this.stopped || signal.aborted) return undefined;
      if (!reply) throw new Error("Compactor returned an empty summary");
      const head = replyHead(reply, own);
      const mark = reply.startsWith(MARK_TEXT, head);
      const onlyHeads = head > 0 && reply.length === head;
      const falseUser = !mark && !info.user && hasUserSpeaker(reply, head);
      // Only safe candidates may have their presentational heads cut and leaf kind applied.
      let text = reply;
      if (!mark && !falseUser && !onlyHeads) {
        text = reply.slice(head);
        if (info.kind !== undefined) text = withKind(text, info.kind);
        if (!text) throw new Error("Compactor returned an empty summary");
      }
      const size = mark || falseUser || onlyHeads ? utf8Bytes(reply) : utf8Bytes(reply.slice(0, head)) + utf8Bytes(text);
      const fits = size <= this.fitBytes;
      // Bytes code adds in front of the model's own line (the kind label), which the model cannot see or spare.
      const added = mark || falseUser || onlyHeads ? 0 : Math.max(0, utf8Bytes(text) - utf8Bytes(reply.slice(head)));
      if (mark || falseUser) refused = true;
      else if (fits && head === 0) return text;
      else if (fits) flawed ??= text;
      else if (size <= this.summaryLimit && (!shortest || size < shortest.size)) shortest = { text, size };
      if (attempt + 1 === this.tries) break;
      if (head > 0 || mark) this.headRetries++;
      else if (falseUser) this.userRetries++;
      if (!fits) this.lengthRetries++;
      retry = mark ? "marker" : head > 0 ? "head" : falseUser ? "user" : "length";
      // The head and the marker are cut from the echoed reply so neither goes back into compressor input.
      const body = mark ? reply.slice(head + MARK_TEXT.length).trimStart() : reply.slice(head);
      const excerpt = utf8Prefix(body, this.summaryLimit);
      const notes = mark ? [MARK_FEEDBACK] : head > 0 ? [HEAD_FEEDBACK] : [];
      if (falseUser) notes.push(USER_FEEDBACK);
      if (!fits) {
        // Replies that miss the limit tend to miss it again by a few bytes, so each miss asks for more room.
        const target = this.nodeBytes - Math.min(Math.floor(this.nodeBytes / 2), Math.ceil(this.nodeBytes / 16) * ++overlong);
        const label = added > 0 ? ` (code puts a ${added}-byte kind label in front of it)` : "";
        // A cut mark alone is read as a hint: replies shrink by about their overage and miss again. Name the amount.
        const excess = size - target;
        notes.push(`${utf8Bytes(body) > this.summaryLimit ? "Previous reply excerpt only; omitted bytes are not a complete summary. " : ""}Too long: your line is ${size} bytes${label}, over the ${this.nodeBytes}-byte limit. Remove at least ${excess} bytes (about ${Math.ceil(excess / 6)} words). Write\nthe whole line again for the same <input>, dropping the least valuable\nitems until it ends before this cut:\n${utf8Prefix(excerpt, Math.max(0, target - added))}| ← CUT`);
      }
      // Keep one bounded feedback turn, not an ever-growing history of full
      // provider replies. The original input stays unchanged on every attempt.
      // A reply that was only heads is echoed as "…": a provider turn needs text.
      feedback = [{ reply: excerpt || "…", instruction: notes.join("\n") }];
    }
    if (flawed !== undefined) return flawed;
    if (!shortest && refused) throw new CompressorRefusedError();
    if (!shortest) throw new Error(`Compactor returned no whole summary within the ${this.summaryLimit}-byte safety ceiling`);
    return shortest.text;
  }

  private ruler(): string {
    return this.nodeBytes === 512
      ? "(about 70 words), the length of this ruler:"
      : "The ruler is a fixed 512-byte reference; the numeric limit above is authoritative:";
  }
}
