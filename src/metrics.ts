import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { Buffer } from "node:buffer";
import type { CompactionRequest, MemoryReadiness } from "./memory.js";
import type { ForegroundWait, OptChatCacheMode } from "./cache.js";
import { PLUGIN_VERSION } from "./version.js";

/**
 * The store's metric sink: one `MetricRow` per line, counts only, appended by OptChat by default. Rows carry a `type`
 * discriminator; a line without one predates it and is a compressor row. New lines are stamped with `pluginVersion`.
 */
export const METRICS_FILE = "metrics.jsonl";

/** Metrics for one completed compressor provider call (`type: "compressor"`). Never carries message content or credentials. */
export interface CompressorUsage {
	readonly type: "compressor";
	/** When the call completed, as an ISO-8601 UTC timestamp. */
	readonly at: string;
	readonly model: string;
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	/** What the node is: a message's leaf (including each page of a long one) or a merge of two lines. */
	readonly node: CompactionRequest["meta"]["node"];
	/** 1-based attempt within one `compact()` call: the first is 1, each retry adds one. */
	readonly attempt: number;
	/** Whole first merges only. Reply size excludes surrounding whitespace. */
	readonly mergeSample?: NonNullable<CompactionRequest["mergeSample"]> & { replyBytes: number };
	/** Why this attempt is a retry (the previous attempt's defect); null on the first attempt. */
	readonly retry: CompactionRequest["meta"]["retry"];
	/** Time spent waiting before the request was sent: admission and the cache lease, summed over provider attempts. */
	readonly waitMs: number;
	/** Provider time only: the call's wall time without `waitMs`. */
	readonly latencyMs: number;
	/** The host's reported cost, or null when the host reports none. */
	readonly costUsd: number | null;
	/** Provider stop reason of the reply ("stop", "length", "error", ...). */
	readonly stopReason: string;
	/** Provider error text when the call failed, without control characters and at most 200 characters; never request content. */
	readonly error: string | null;
}

/** How OptChat answered one host compaction: the fixed marker at the host's cut, the marker with the cut moved to the open turn, or a cancel. */
export type HostCompactionOutcome = "marker" | "cut-moved" | "cut-in-turn" | "cancelled";

/** Why a host compaction was cancelled: a closed vocabulary, never message content. */
export type HostCompactionCancelReason =
	| "not-ready"
	| "nothing-older"
	| "leftover-summary"
	| "anchor-not-cut-point"
	| "anchor-not-in-branch";

/** The branch that chose the cut, even when multiple branches produce the same outcome. */
export type HostCutDecision =
	| "not-ready"
	| "no-anchor"
	| "anchor-not-dropped"
	| "anchor-not-kept"
	| "prior-in-turn-cut"
	| "leftover-summary"
	| "no-older-history"
	| "open-turn-larger"
	| "anchor-cut-point"
	| "anchor-not-cut-point"
	| "anchor-not-in-branch";

/** Counts and fixed labels, never entry IDs, anchor hashes or summaries. */
export interface HostCutDiagnostic {
	readonly decision: HostCutDecision;
	readonly messagesToSummarize: number;
	readonly turnPrefixMessages: number;
	readonly anchor: "first" | "after" | null;
	/** Position in the host's proposed drop (summary messages followed by turn prefix); null if not matched. */
	readonly droppedAnchorIndex: number | null;
	readonly hasRecoveryPointer: boolean;
	/** UTF-8 bytes of the serialized messages on each side of the anchor; null when no comparison ran. */
	readonly olderBytes: number | null;
	readonly openTurnBytes: number | null;
}

/** One host compaction request and its answer (`type: "host-compaction"`). */
export interface HostCompactionRow {
	readonly type: "host-compaction";
	readonly at: string;
	readonly outcome: HostCompactionOutcome;
	/** Set exactly when `outcome` is "cancelled". */
	readonly reason: HostCompactionCancelReason | null;
	/** The host's token count before the compaction; null when the host gave none. */
	readonly tokensBefore: number | null;
	readonly cut: HostCutDiagnostic;
}

export type RequestRefusalReason =
	| "tools-inactive"
	| "turn-missing"
	| "memory-failed"
	| "memory-inactive"
	| "memory-opening"
	| "memory-closed"
	| "summary-failed"
	| "settle-timeout"
	| "unexpected-error";

/** A main context request OptChat aborted, not a cancelled wait or a compressor provider refusal. */
export interface RequestRefusalRow {
	readonly type: "request-refusal";
	readonly at: string;
	readonly reason: RequestRefusalReason;
	/** Only for settlement refusals. No message IDs or contents. */
	readonly readiness?: Pick<MemoryReadiness, "state" | "missingLeaves" | "queuedMerges" | "capacity">;
	/**
	 * Only for settlement refusals: what the main-model stand-in did during the wait, and the compressor pause
	 * still in force. Counters only, so an outage can be read without a provider's error text.
	 */
	readonly settle?: {
		readonly rescueCalls: number;
		readonly rescuedLeaves: number;
		readonly backoffMs: number;
	};
	readonly hostMessages: number;
	readonly openTurn: boolean;
	readonly hasRecoveryPointer: boolean;
	readonly priorInTurnCut: boolean;
}

/** One rules-gate triage of a user message (`type: "rules"`): probabilities and the decision, never the message or any rule text. */
export interface RulesRow {
	readonly type: "rules";
	readonly at: string;
	/** P(rule) of the whole message; null when the judge's answer is missing or malformed. */
	readonly pRule: number | null;
	/** The highest P(rule) over the message's sentences; null when the message was judged as one sentence or no sentence answer is usable. */
	readonly pSentenceMax: number | null;
	/** How many sentences were judged one by one (0 or 1 when the message was judged whole). */
	readonly sentences: number;
	/** The `--optchat-rule-add` threshold in force. */
	readonly cutoff: number;
	/** A rule was written: added, or replacing an earlier one. */
	readonly added: boolean;
}

/** The gate keys a judgment row can name, in status order. */
export const JUDGMENT_GATES = ["rules", "prefetch", "value-score", "recall"] as const;
export type JudgmentGate = (typeof JUDGMENT_GATES)[number];

/**
 * Judge spend for one gate since its previous row (`type: "judgment"`): counts, tokens, reported cost and failures,
 * never a question, a state, an answer or a model's text. Written at most once per gate per minute, so a busy gate
 * costs one small row a minute instead of one per judgment.
 */
export interface JudgmentRow {
	readonly type: "judgment";
	readonly at: string;
	readonly gate: JudgmentGate;
	/** Judge calls that returned, including ones answered wholly from the host's answer cache. */
	readonly calls: number;
	/** Calls that threw; they may still have been billed. */
	readonly failures: number;
	readonly input: number;
	readonly output: number;
	/** Sum of the reported cost over `calls`; calls that reported none are in `unknownCost`. */
	readonly reportedUsd: number;
	/** Calls whose result reported no finite cost, never counted as $0. */
	readonly unknownCost: number;
	/** Summed wall time of these judgments. */
	readonly ms: number;
}

/** Active main hook, possibly a side request. Not a send, response, or hit. */
export interface CacheHookRow {
	readonly type: "cache-hook";
	readonly at: string;
	readonly mode: OptChatCacheMode;
	readonly route: "codex-lb" | "other";
	readonly wait: ForegroundWait;
	readonly waitMs: number;
}

/**
 * What the gates added to one assembled main request (`type: "gate-bytes"`): sizes only, never text. The view is what
 * the model always reads; the rules and prefetch blocks are the gates' addition on top of it, and the bytes are what
 * that addition costs on every request.
 */
export interface GateBytesRow {
	readonly type: "gate-bytes";
	readonly at: string;
	/** Bytes of the view message as sent, including the memory instructions when they were carried. */
	readonly viewBytes: number;
	/** Standing rules carried in the `<rules>` block. */
	readonly rules: number;
	/** Bytes of the `<rules>` block; 0 when the turn carried no rule. */
	readonly ruleBytes: number;
	/** Bytes of the `<prefetch>` block; 0 when the gate did not contribute. */
	readonly prefetchBytes: number;
}

/**
 * One failed asynchronous store write (`type: "store-write"`). The store accepts no write after it. Never the record,
 * the summary or a path.
 */
export interface StoreWriteRow {
	readonly type: "store-write";
	readonly at: string;
	/** A log or tree record, or the view snapshot. */
	readonly phase: "record" | "view";
	/** The stream of a record write; null for a view write. */
	readonly stream: "main" | "tree" | null;
	/** Error code and system call, or the store's own error text without its path; at most 200 characters. */
	readonly error: string | null;
}

/**
 * What one store close or archive waited for (`type: "store-close"`): counts only. Written before the directory and the
 * lease are released, and only when the store used asynchronous writes.
 */
export interface StoreCloseRow {
	readonly type: "store-close";
	readonly at: string;
	readonly close: "close" | "archive";
	/** Record writes not yet settled when the close began. */
	readonly pendingRecords: number;
	/** View writes queued or in flight when the close began; coalesced snapshots count once. */
	readonly pendingViews: number;
	/** Time spent finishing those writes and closing the log writers. */
	readonly waitedMs: number;
	/** Log writers that failed to close; a failed write has its own `store-write` row. */
	readonly errors: number;
}

/** Every row type the sink holds. */
export type MetricRow =
	| CacheHookRow
	| CompressorUsage
	| GateBytesRow
	| HostCompactionRow
	| RequestRefusalRow
	| RulesRow
	| JudgmentRow
	| StoreWriteRow
	| StoreCloseRow;

/** Bounds provider error text for diagnostics: control characters removed, at most 200 characters. */
export function boundedProviderError(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
	return text ? text.slice(0, 200) : null;
}

/**
 * Whether a parsed sink line is a compressor row: it says `type: "compressor"`, or it carries no `type` (written before rows
 * were typed). Every reader that counts compressor calls or sums their cost must filter with this.
 */
export function isCompressorRow(value: unknown): boolean {
	if (value === null || typeof value !== "object" || !("type" in value)) return true;
	return value.type === "compressor";
}

/** Compressor calls recorded in a metric sink, with the host's reported cost summed. */
export interface CompressorSpend {
	readonly calls: number;
	/** Sum of the reported `costUsd` values; calls without one are counted in `unknownCost`, never as zero. */
	readonly reportedUsd: number;
	readonly unknownCost: number;
}

/** Judge spend for one gate, summed over its judgment rows in a metric sink. */
export interface JudgmentSpend {
	readonly calls: number;
	readonly failures: number;
	readonly reportedUsd: number;
	readonly unknownCost: number;
}

function isJudgmentRow(value: unknown): value is JudgmentRow {
	if (value === null || typeof value !== "object") return false;
	if (!("type" in value) || value.type !== "judgment") return false;
	if (!("gate" in value) || typeof value.gate !== "string") return false;
	return (JUDGMENT_GATES as readonly string[]).includes(value.gate);
}

export function readJudgmentSpend(path: string): Map<JudgmentGate, JudgmentSpend> {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Map();
		throw error;
	}
	const spend = new Map<JudgmentGate, JudgmentSpend>();
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isJudgmentRow(value)) continue;
		// A hand-edited or torn line can still hold a non-number; count it as zero, never as NaN.
		const prior = spend.get(value.gate);
		spend.set(value.gate, {
			calls: (prior?.calls ?? 0) + (Number.isFinite(value.calls) ? value.calls : 0),
			failures: (prior?.failures ?? 0) + (Number.isFinite(value.failures) ? value.failures : 0),
			reportedUsd: (prior?.reportedUsd ?? 0) + (Number.isFinite(value.reportedUsd) ? value.reportedUsd : 0),
			unknownCost: (prior?.unknownCost ?? 0) + (Number.isFinite(value.unknownCost) ? value.unknownCost : 0),
		});
	}
	return spend;
}

/**
 * Sums a metric sink's compressor rows; non-compressor rows are not calls. A missing file is zero calls. A line
 * that does not parse (a torn final append) or carries no finite `costUsd` is still one call, with unknown cost. Other read
 * failures throw.
 */
export function readCompressorSpend(path: string): CompressorSpend {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { calls: 0, reportedUsd: 0, unknownCost: 0 };
		throw error;
	}
	let calls = 0;
	let reportedUsd = 0;
	let unknownCost = 0;
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let cost: unknown;
		try {
			const value: unknown = JSON.parse(line);
			if (!isCompressorRow(value)) continue;
			cost = value && typeof value === "object" && "costUsd" in value ? value.costUsd : null;
		} catch {
			cost = null;
		}
		calls++;
		if (typeof cost === "number" && Number.isFinite(cost)) reportedUsd += cost;
		else unknownCost++;
	}
	return { calls, reportedUsd, unknownCost };
}

/** Append one JSON line with O_APPEND, creating the file with mode 0600. Best effort: the caller reports failures. */
export function appendMetric(path: string, row: MetricRow): void {
	const bytes = Buffer.from(`${JSON.stringify({ ...row, pluginVersion: PLUGIN_VERSION })}\n`, "utf8");
	const fd = openSync(path, "a", 0o600);
	try {
		let written = 0;
		while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
	} finally {
		closeSync(fd);
	}
}
