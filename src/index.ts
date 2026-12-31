import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { clampThinkingLevelForModel, Effort } from "@oh-my-pi/pi-catalog";
import { requiresNativeTools } from "@oh-my-pi/pi-catalog/compat/tools";
import {
	completeSimple,
	type AssistantMessage,
	type FetchImpl,
	type ImageContent,
	type Judge,
	type JudgmentResult,
	type Message as LlmMessage,
	type Model,
	type Questions,
	type TextContent,
	type Tool,
	type UserMessage,
} from "@oh-my-pi/pi-ai";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import type {
	ContextEvent,
	ContextEventResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
	SessionEntry,
	ToolResultEvent,
	ToolResultEventResult,
} from "@oh-my-pi/pi-coding-agent";
import {
	applyOptChatCache,
	OptChatCacheCoordinator,
	type OptChatCacheMode,
	type OptChatCacheRelease,
	viewBlocks,
	viewPartition,
	type ViewPartition,
} from "./cache.js";
import { dialectKey, sharedToolsAllowed } from "./dialect.js";
import {
	defaultStoreDirectory,
	fallbackStoreDirectory,
	globalStoreDirectory,
	readConfig,
	readEnabled,
	registerFlags,
	type OptChatConfig,
} from "./config.js";
import { ContextPressure } from "./pressure.js";
import { exportHtml, importHistoryAsync } from "./history.js";
import { writeExportFile } from "./export-file.js";
import { attachChildView, publishChildSource, registerMemoryTools, UNGUARDED, type ChildView, type PageEnvelope, type WorkEnvelope } from "./handoff.js";
import {
	appendMetric,
	boundedProviderError,
	METRICS_FILE,
	readCompressorSpend,
	readJudgmentSpend,
	type CompressorUsage,
	type HostCompactionCancelReason,
	type HostCompactionRow,
	type MetricRow,
	type HostCutDecision,
	type HostCutDiagnostic,
	type RequestRefusalReason,
} from "./metrics.js";
import { captureWaitReports, captureWorkReports, type ArtifactPathSource, type CapturedWorkReport } from "./reports.js";
import { parseCoordination, type ImageAttachment, type ImageMimeType, type MessageMetadata, type WorkMetadata } from "./archive.js";
import {
	CompressorLocalError, CompressorProviderError, CompressorRefusedError, Memory, RESCUE_CALLS, type CompactionRequest, type StandIn, type Summarize,
} from "./memory.js";
import { HOST_COMPACTION_SUMMARY, hostCompactionSummaryInTurn, inTurnMarkerHead, type CutSpan, type MessageSpan, VIEW_DOC } from "./prompts.js";
import { pruneStores, storeBytesLabel } from "./prune.js";
import { nextArchivePath, Store, StoreLeaseConflictError, type Kind, type Message } from "./store.js";
import { boundedGateError, hostJudge, judgeWithin, sessionFallbackOf, utf8Length, type JudgeFactory, type NamedJudge } from "./system1/judge.js";
import { counted, GATE_KEYS, GATE_LABEL, GATE_PURPOSE, GateCounts, GateSpend, INACTIVE_REASON, type GateKey, type Judging } from "./system1/gates.js";
import { LEDGER_FILE, RuleLedger, renderRules, type Rule } from "./system1/ledger.js";
import { prefetchBlock, PREFETCH_MS } from "./system1/prefetch.js";
import { recall, registerRecallTool, renderRecall } from "./system1/recall.js";
import { gatherEvidence, registerEvidenceTool, renderEvidence, type EvidenceMemory, type EvidenceResult } from "./system1/evidence.js";
import { extractionState, openRouterExtractor, renderExtraction, type Extractor } from "./system1/extract.js";
import { decideTriage, ruleSentences, triageProbabilities, triageQuestions, triageState, triageTargets } from "./system1/rules.js";
import { valueHint } from "./system1/value.js";
import { gatherDecisions, registerDecisionsTool, renderDecisions } from "./decisions.js";
import { discoverWork, registerWorkDiscoveryTool } from "./work-discovery.js";
import { registerProjectEvidenceTool, type ProjectEvidenceRegistration } from "./project-evidence.js";
import { readSourcePage } from "./source-page.js";
import { PLUGIN_VERSION } from "./version.js";

/** The `openrouter` key as the host resolves it at call time; the plugin reads no environment variable itself. */
const hostExtractor = (ctx: ExtensionContext | undefined): Extractor =>
	openRouterExtractor(async () => ctx?.modelRegistry.getApiKeyForProvider("openrouter", ctx.sessionManager.getSessionId()));

type AgentMessage = ContextEvent["messages"][number];

/** A command reads the current identity; neither a stale context nor a path is an identity fallback. */
function statusSessionId(ctx: ExtensionCommandContext): string {
	try {
		const id: unknown = ctx.sessionManager?.getSessionId?.();
		return typeof id === "string" && id.length > 0 && id.length <= 128 && !/[^A-Za-z0-9._-]/.test(id) ? id : "unknown";
	} catch {
		return "unknown";
	}
}

/** Available even when no main-session OptChat instance was created. */
function diagnosticStatusLines(
	ctx: ExtensionCommandContext,
	mainMode?: OptChatCacheMode,
	compressorMode?: OptChatCacheMode,
): string[] {
	return [
		`version: ${PLUGIN_VERSION}`,
		`session: ${statusSessionId(ctx)}`,
		`cache mutation (last encoded main-hook request, including side requests): ${mainMode ?? "unknown"}`,
		`cache mutation (last encoded compressor request): ${compressorMode ?? "unknown"}`,
		"cache mutation reports local payload changes, not sends, provider acceptance or cache hits; unchanged does not mean caching is disabled; last requests may use a different model",
	];
}

/** Appended to the host system prompt; byte-identical on every request so it stays cached. */
export const SYSTEM_BLOCK = `# OptChat memory\n\n${VIEW_DOC}`;

/**
 * The host gives a context handler 30 s in total, then sends the request
 * unchanged. Startup wait and settle share one deadline that ends before that.
 */
export const SETTLE_TIMEOUT_MS = 25_000;
const HOST_HANDLER_LIMIT_MS = 30_000;
/** Absolute wall deadline for the main-model fallback after an original compressor refusal: admission, auth, lease and response. */
const MAIN_FALLBACK_DEADLINE_MS = 30_000;
const IDLE_POLL_MS = 250;
const TOOL_NAMES: readonly string[] = ["zoom", "date", "work", "chat_search"];
/** Host tools whose arguments and results are the model's private thoughts: never logged. */
const PRIVATE_TOOLS: Record<string, true> = { think: true };
const SKILL_PROMPT_MESSAGE_TYPE = "skill-prompt";
/** Host messages that deliver a background job's output into the chat. */
const BACKGROUND_RESULT_TYPES: Record<string, true> = { "async-result": true, "launch-completion": true };
/** Bound for one rules triage judgment. */
const TRIAGE_MS = 20_000;
/**
 * Triage still running at shutdown is waited for at most this long, then abandoned. It stays under the host's
 * 2 s session_shutdown handler cap, so the wait finishes inside the host's window.
 */
const SHUTDOWN_TRIAGE_MS = 1_500;
/** Prefetch uses the settle deadline's remaining time minus this margin, so it never delays past that deadline. */
const PREFETCH_MARGIN_MS = 500;
/** At most one non-blocking lease attempt at a fresh prompt; no idle polling. */
const LEASE_RETRY_MIN_MS = 250;
const LEASE_RETRY_MAX_MS = 4_000;

export interface OptChatOptions {
	/** Bounded wait for startup and the view's summaries before a fresh turn is refused; below 30 s. */
	settleTimeoutMs?: number;
	/** Metric-only, per completed compressor call; receives no message content or credentials. */
	onCompressorUsage?: (usage: CompressorUsage) => void;
	/**
	 * Checked before every compressor provider attempt, including retries. `false`, or a throw, fails that
	 * call closed: nothing is sent and no summary is published.
	 */
	/** Called before every compaction provider attempt with the sending model's `provider/id`; false refuses the attempt. */
	admitCompressorCall?: (model: string) => boolean | Promise<boolean>;
	/** Output cap for compressor requests, an integer from 1 to 512. Unset: the model's own maximum. */
	compressorMaxTokens?: number;
	/**
	 * The judge for each System One gate, resolved per call with the gate's purpose. Default: the host judge role.
	 * Undefined means no judge: the gate does not run, and a tool call is blocked (fail closed).
	 */
	judge?: JudgeFactory;
	/** The `chat_evidence` extractor while `--optchat-extract` is on. Default: OpenRouter Clairic keyed from the host's `openrouter` credential. */
	extractor?: (ctx: ExtensionContext | undefined) => Extractor;
}

/**
 * Reasoning for a compressor call. With an explicit output cap, reasoning is off: a budget-thinking
 * request makes the SDK raise max_tokens above the cap, and provider usage.output counts reasoning
 * tokens, so the cap could not bind. Without a cap, the default (medium effort) is unchanged.
 */
export function compressorReasoning(model: Model, maxTokens: number | undefined) {
	return maxTokens === undefined ? clampThinkingLevelForModel(model, Effort.Medium) : undefined;
}

/** Compressor-call policy: admission before each provider attempt and an optional output cap. */
interface CompressorPolicy {
	readonly admit?: (model: string) => boolean | Promise<boolean>;
	readonly maxTokens?: number;
}

class Refusal extends Error {
	/** `resend`: the refused batch held a user message, so a "ready to resend" notice has an addressee. */
	constructor(readonly reason: RequestRefusalReason, message: string, readonly resend = false) {
		super(message);
	}
}

/** pi-ai reports a provider refusal (Anthropic `stop_reason: refusal`) as stopReason "error" with an errorMessage beginning "Refusal". */
function isProviderRefusal(reply: AssistantMessage): boolean {
	return reply.stopReason === "error" && (reply.errorMessage ?? "").startsWith("Refusal");
}

/** Retry-After is seconds or an HTTP date. Some transports report a millisecond header instead. */
function retryAfterHeader(headers: unknown): number {
	if (!(headers instanceof Headers) && !wireObject(headers)) return 0;
	let delay = 0;
	const fields = headers instanceof Headers ? headers.entries() : Object.entries(headers);
	for (const [key, value] of fields) {
		if (typeof value !== "string" || !value.trim()) continue;
		const name = key.toLowerCase();
		if (name !== "retry-after" && name !== "retry-after-ms") continue;
		const numeric = Number(value);
		const ms = name === "retry-after-ms" ? numeric
			: Number.isNaN(numeric) ? Date.parse(value) - Date.now() : numeric * 1_000;
		if (Number.isFinite(ms)) delay = Math.max(delay, ms);
	}
	return delay;
}

function compressorFailure(model: Model, status: number | undefined, text: string | undefined, headerMs: number): CompressorProviderError {
	// pi-ai may not expose failed HTTP responses through onResponse. Its error
	// formatter can append this suffix to the unbounded errorMessage instead.
	const hint = Number(/(?:^|\s)retry-after-ms=(\d+(?:\.\d+)?)(?=\s|$)/i.exec(text ?? "")?.[1]);
	const retryAfterMs = Math.max(headerMs, Number.isFinite(hint) ? hint : 0);
	const detail = boundedProviderError(text);
	return new CompressorProviderError(
		`${model.provider}/${model.id} request failed${status === undefined ? "" : ` (HTTP ${status})`}${detail ? `: ${detail}` : ""}`,
		status,
		retryAfterMs,
	);
}

/** Keep the head and tail of a long tool result, with a note of what was cut; never longer than `cap`. */
export function capText(text: string, cap: number): string {
	if (text.length <= cap) return text;
	const note = (removed: number) => `\n\n[${removed} of ${text.length} characters cut]\n\n`;
	const keep = cap - note(10 ** String(text.length).length - 1).length;
	if (keep <= 0) {
		// No room for the note: a plain head cut, without splitting a surrogate pair.
		const end = Math.max(0, cap);
		const lastCode = text.charCodeAt(end - 1);
		return text.slice(0, end > 0 && lastCode >= 0xd800 && lastCode <= 0xdbff ? end - 1 : end);
	}
	let head = Math.ceil(keep / 2);
	let tailStart = text.length - (keep - head);
	// Never split a surrogate pair.
	const last = text.charCodeAt(head - 1);
	if (head > 0 && last >= 0xd800 && last <= 0xdbff) head--;
	const first = text.charCodeAt(tailStart);
	if (tailStart < text.length && first >= 0xdc00 && first <= 0xdfff) tailStart++;
	return text.slice(0, head) + note(tailStart - head) + text.slice(tailStart);
}

function stamp(message: AgentMessage): number {
	if (!("timestamp" in message)) return Number.NEGATIVE_INFINITY;
	const value: unknown = message.timestamp;
	return typeof value === "number" && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

/**
 * Identity of a message across the host's copies of it. Assistant content is
 * not hashed: listeners may receive it display-deobfuscated while requests carry
 * it obfuscated.
 */
function keyOf(message: AgentMessage): string {
	const at = `${message.role}:${stamp(message)}`;
	if (message.role === "assistant") return at;
	if (message.role === "toolResult") return `${at}:${message.toolCallId}`;
	const body = "content" in message ? message.content : "";
	return `${at}:${Bun.hash(JSON.stringify(body) ?? "").toString(36)}`;
}

/** A stored image's text label and, once durable, its attachment. */
interface ImageLabel {
	readonly text: string;
	readonly attachment?: ImageAttachment;
}

/** Stores one image of a message: the label keeps its place in the text. */
type ImageSaver = (part: ImageContent, index: number) => ImageLabel;

/** Host-side capture for one message: full tool output (before the cap) and durable images. */
interface Capture {
	readonly full: (toolCallId: string) => string | undefined;
	readonly image: ImageSaver;
	/** The session's artifact lookup, used to hydrate work reports whose output was saved as an artifact. */
	readonly artifacts?: ArtifactPathSource;
}

/** Session-local host call identity; only its durable message ID is stored. */
interface PendingCall {
	readonly messageId: number;
	readonly toolName: string;
}

interface Entry {
	readonly kind: Kind;
	readonly text: string;
	/** Own recorded time, for work reports; otherwise the message's. */
	readonly at?: number;
	readonly metadata?: MessageMetadata;
	readonly call?: { readonly id: string; readonly name: string };
}

/** Matches the store's per-message image bound. */
const MAX_IMAGES = 32;

function isImageMime(value: string): value is ImageMimeType {
	return value === "image/png" || value === "image/jpeg" || value === "image/webp";
}

/** Text in content order; each image becomes its label and, once durable, its attachment at the source index. */
function contentOf(
	content: string | readonly (TextContent | ImageContent | { type: "audio" | "video" })[],
	image: ImageSaver,
): { text: string; images: ImageAttachment[] } {
	if (typeof content === "string") return { text: content, images: [] };
	const images: ImageAttachment[] = [];
	const text = content
		.map((part, index) => {
			if (part.type === "text") return part.text;
			// OMP 19.6 added media blocks. Never send non-images to the image saver, even with a misleading MIME.
			if (part.type !== "image") return part.type === "audio" ? "[audio not stored]" : "[video not stored]";
			const label: ImageLabel =
				images.length < MAX_IMAGES ? image(part, index) : { text: "[image not stored: more than 32 images]" };
			if (label.attachment) images.push(label.attachment);
			return label.text;
		})
		.join("\n");
	return { text, images };
}

function metadataOf(work: WorkMetadata | undefined, images: readonly ImageAttachment[]): MessageMetadata | undefined {
	if (work === undefined && images.length === 0) return undefined;
	return { ...(work === undefined ? {} : { work }), ...(images.length === 0 ? {} : { images }) };
}

function workOf(
	source: WorkMetadata["source"],
	completeness: WorkMetadata["completeness"],
	id: string | undefined,
	agentId: string | undefined,
): WorkMetadata {
	return {
		source,
		completeness,
		...(id === undefined ? {} : { id }),
		...(agentId === undefined ? {} : { agentId }),
	};
}

/** The newest captured work recorded under this name, among messages before `before`. */
function findWork(
	messages: readonly Message[],
	name: string,
	before: number,
): { message: Message; work: WorkMetadata } | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		const work = message.metadata?.work;
		if (work && message.i < before && (work.id === name || work.agentId === name || work.name === name)) {
			return { message, work };
		}
	}
	return undefined;
}

/** Up to `count` names a captured work record answers to, newest first, for a failed lookup's advice. */
function recentWorkNames(messages: readonly Message[], before: number, count = 5): string[] {
	const names: string[] = [];
	const seen = new Set<string>();
	for (let index = messages.length - 1; index >= 0 && names.length < count; index--) {
		const message = messages[index]!;
		const work = message.metadata?.work;
		if (!work || message.i >= before) continue;
		const name = work.name ?? work.id ?? work.agentId;
		if (name === undefined || seen.has(name)) continue;
		seen.add(name);
		names.push(name);
	}
	return names;
}

/**
 * Captured work entries: one per delivered batch member, each carrying its report's own timestamp.
 * A report with an incomplete output says why, so the log never presents partial output as whole.
 */
async function workEntries(
	source: WorkMetadata["source"],
	details: unknown,
	text: string,
	images: readonly ImageAttachment[],
	at: number,
	capture: Capture,
): Promise<Entry[]> {
	const { reports } = await captureWorkReports({
		source,
		details,
		text,
		timestamp: at,
		sessionManager: capture.artifacts,
	});
	if (reports.length === 0) {
		return [{ kind: "work", text, metadata: metadataOf(workOf(source, "pointer-only", undefined, undefined), images) }];
	}
	return reportEntries(reports, images);
}

/** One work entry per captured report; the first carries the message's images. */
function reportEntries(reports: readonly CapturedWorkReport[], images: readonly ImageAttachment[]): Entry[] {
	return reports.map((report, index) => ({
		kind: "work",
		text: report.reason === undefined ? report.body : `[incomplete: ${report.reason}] ${report.body}`,
		at: report.timestamp,
		metadata: metadataOf(report.work, index === 0 ? images : []),
	}));
}

/**
 * A `wait` result that recovered finished subagent reports: each report is work under its job id and agent name,
 * as the async result the host would otherwise have delivered, and the result itself stays an echo only for what
 * else it said, with those reports replaced by pointers. A result with no such report is an echo, as ever.
 */
async function waitEntries(
	details: unknown,
	text: string,
	images: readonly ImageAttachment[],
	at: number,
	capture: Capture,
): Promise<Entry[]> {
	const { reports, rest } = await captureWaitReports({ details, text, timestamp: at, sessionManager: capture.artifacts });
	const echo: Entry[] = rest === undefined ? [] : [{ kind: "echo", text: rest, metadata: metadataOf(undefined, images) }];
	return [...echo, ...reportEntries(reports, echo.length === 0 ? images : [])];
}

/** Completed chat entries of one host message, in order; thoughts are never logged. */
async function entriesOf(
	message: AgentMessage,
	capture: Capture,
): Promise<Entry[]> {
	switch (message.role) {
		case "user": {
			if (message.synthetic === true || message.attribution === "agent") return [];
			const { text, images } = contentOf(message.content, capture.image);
			return text.length > 0 ? [{ kind: "user", text, metadata: metadataOf(undefined, images) }] : [];
		}
		case "custom": {
			if (message.customType === "collab:agent-message") {
				if (message.attribution !== "agent" || typeof message.content !== "string" ||
					message.content.trim().length === 0 || utf8Length(message.content) > 16_384) return [];
				const coordination = parseCoordination(message.details);
				if (!coordination) return [];
				return [{
					kind: "note",
					text: `Agent ${coordination.sender.instanceId}:\n${message.content}`,
					metadata: { coordination },
				}];
			}
			// Admission precedes extraction: a message nothing admits never reaches capture.image, so it stores no image.
			const skill = message.customType === SKILL_PROMPT_MESSAGE_TYPE && message.attribution === "user";
			const background = Object.hasOwn(BACKGROUND_RESULT_TYPES, message.customType);
			if (!skill && !background) return [];
			const { text, images } = contentOf(message.content, capture.image);
			if (text.length === 0) return [];
			// A skill invoked by the user is the user's own ask.
			if (skill) return [{ kind: "user", text, metadata: metadataOf(undefined, images) }];
			// A background job's report: work delivered to the chat, marked so it never reads as the user's words.
			const source = message.customType === "launch-completion" ? "launch-completion" : "async-result";
			return workEntries(source, message.details, text, images, stamp(message), capture);
		}
		case "assistant":
			return assistantEntries(message, capture);
		case "toolResult": {
			if (Object.hasOwn(PRIVATE_TOOLS, message.toolName)) return [];
			const { text, images } = contentOf(message.content, capture.image);
			// The live result was capped after its full text was captured; the durable log keeps all of it.
			const full = capture.full(message.toolCallId) ?? text;
			const echo = message.isError ? `[error] ${full}` : full;
			if (message.toolName === "wait") return waitEntries(message.details, echo, images, stamp(message), capture);
			if (message.toolName !== "task") return [{ kind: "echo", text: echo, metadata: metadataOf(undefined, images) }];
			// A subagent's report is work, with the provenance the capture records from its details.
			return workEntries("task", message.details, echo, images, stamp(message), capture);
		}
		default:
			return [];
	}
}

/**
 * Talk and tool entries of a finished reply. Public image parts are stored with the talk they sit in;
 * thinking is never logged, and the store's per-message image bound applies as it does to user content.
 */
function assistantEntries(message: AssistantMessage, capture: Capture): Entry[] {
	// A stopped or failed reply never finished; the messages it never took stay unanswered.
	if (message.stopReason === "aborted" || message.stopReason === "error") return [];
	const entries: Entry[] = [];
	let talk: string[] = [];
	let images: ImageAttachment[] = [];
	let stored = 0;
	const flushTalk = () => {
		const text = talk.join("\n");
		if (text.trim().length > 0) entries.push({ kind: "talk", text, metadata: metadataOf(undefined, images) });
		talk = [];
		images = [];
	};
	message.content.forEach((part, index) => {
		if (part.type === "text") talk.push(part.text);
		else if (part.type === "image") {
			const label: ImageLabel =
				stored < MAX_IMAGES ? capture.image(part, index) : { text: "[image not stored: more than 32 images]" };
			talk.push(label.text);
			if (label.attachment) {
				images.push(label.attachment);
				stored++;
			}
		} else if (part.type === "toolCall" && !Object.hasOwn(PRIVATE_TOOLS, part.name)) {
			flushTalk();
			entries.push({
				kind: "tool", text: `${part.name} ${JSON.stringify(part.arguments ?? {})}`,
				call: { id: part.id, name: part.name },
			});
		}
	});
	flushTalk();
	return entries;
}

function assistantReply(model: Model, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The message a branch entry gives the host's compaction preparation, built the way the host builds it
 * (pi-agent-core `getMessageFromEntry`), so `stamp` and `keyOf` identify it as they identify the live message.
 */
function branchEntryMessage(entry: SessionEntry): AgentMessage | undefined {
	switch (entry.type) {
		case "message":
			return entry.message;
		case "custom_message":
			return {
				role: "custom",
				customType: entry.customType,
				content: entry.content,
				display: entry.display,
				details: entry.details,
				attribution: entry.attribution,
				timestamp: new Date(entry.timestamp).getTime(),
			};
		case "branch_summary":
			return { role: "branchSummary", summary: entry.summary, fromId: entry.fromId, timestamp: new Date(entry.timestamp).getTime() };
		default:
			return undefined;
	}
}

/** Roles of `message` entries where the host may cut a compaction (pi-agent-core `findValidCutPoints`); never toolResult. */
const CUT_ROLES: Readonly<Record<string, true>> = {
	bashExecution: true,
	hookMessage: true,
	branchSummary: true,
	compactionSummary: true,
	user: true,
	assistant: true,
};

function isCutPoint(entry: SessionEntry): boolean {
	if (entry.type === "message") return Object.hasOwn(CUT_ROLES, entry.message.role);
	return entry.type === "branch_summary" || entry.type === "custom_message";
}

interface Mark {
	key: string;
	stamp: number;
}

function mark(message: AgentMessage): Mark {
	return { key: keyOf(message), stamp: stamp(message) };
}

/** A reply or a tool result: the turn's own work. */
function isStep(message: AgentMessage): boolean {
	return message.role === "assistant" || message.role === "toolResult";
}

/** The host leaves these replies out when it rebuilds its list after a compaction, although their entries stay. */
function isStoppedReply(message: AgentMessage): boolean {
	return message.role === "assistant" && (message.stopReason === "aborted" || message.stopReason === "error");
}

/**
 * One turn: from a fresh prompt to the run's terminal end. Steering, asides,
 * follow-ups and retries delivered meanwhile belong to it.
 */
interface Turn {
	/** Snapshot taken before the turn's first message was logged; sent unchanged on every request. */
	blocks: TextContent[];
	readonly viewBytes: number;
	partition: ViewPartition;
	timestamp: number;
	/** Human rules present when the turn opened. Additions stay frozen; retired identities are filtered on emission. */
	readonly rules: readonly Rule[];
	/** Prefetch messages, frozen at the turn's start; empty when prefetch is off or has no result. */
	extra: UserMessage[];
	/** First host message of the turn. */
	first?: Mark;
	/** Set once the log reaches `first`, whether or not that message stores an entry (most host notices store none). */
	begun?: boolean;
	/** Memory id of the first entry the turn stored, once durable: a compaction that cuts inside the turn points here. */
	firstId?: number;
	/** Last host message before the turn, when the turn began with no new message. */
	after?: Mark;
	/** Memory ids of each reply, tool result and user message logged since the turn opened, by message key: a cut inside the turn names them. */
	spans?: Map<string, MessageSpan>;
	/** Set once the host list holds an in-turn compaction summary of this turn. */
	cut?: boolean;
	/** Set once a request was refused because the host list no longer holds the turn: the run's end closes it. */
	lost?: boolean;
}

interface Pending {
	controller: AbortController;
	/** The new messages waiting for the snapshot; logged however the wait ends. */
	tail: AgentMessage[];
	superseded: boolean;
	abandoned: boolean;
}

type State =
	| { kind: "starting" }
	| { kind: "ready" }
	| { kind: "failed"; reason: string }
	/** Lease conflict at startup: no memory and no host changes; the reason names the directory. */
	| { kind: "inactive"; reason: string; retry?: { after: number; delay: number } }
	| { kind: "closed" };

/** The session entry type OptChat appends when it goes inactive; its data holds the `reason` and the store `directory`. */
const INACTIVE_ENTRY = "optchat-inactive";

type WireObject = Record<string, unknown>;

/** The answer to one host compaction, with the outcome and cancel reason the metric sink records for it. */
interface CompactionAnswer {
	readonly result: SessionBeforeCompactResult;
	readonly outcome: HostCompactionRow["outcome"];
	readonly reason: HostCompactionCancelReason | null;
	readonly cut: HostCutDiagnostic;
}

function wireObject(value: unknown): value is WireObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Exact JSON-shaped wire equality except cache metadata; no serialization or temporary arrays. */
function sameWireValue(left: unknown, right: unknown): boolean {
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return Object.is(left, right);
	if (Array.isArray(left)) {
		if (!Array.isArray(right) || left.length !== right.length) return false;
		for (let index = 0; index < left.length; index++) {
			if (!Object.hasOwn(left, index) || !Object.hasOwn(right, index) ||
				!sameWireValue(left[index], right[index])) return false;
		}
		return true;
	}
	if (!wireObject(left) || !wireObject(right)) return false;
	let leftCount = 0;
	let rightCount = 0;
	for (const key in left) {
		// These two fields mark cache placement, not the encoded prompt or tool definition.
		if (!Object.hasOwn(left, key) || key === "cache_control" || key === "prompt_cache_breakpoint") continue;
		leftCount++;
		if (!Object.hasOwn(right, key) || !Object.prototype.propertyIsEnumerable.call(right, key) ||
			!sameWireValue(left[key], right[key])) return false;
	}
	for (const key in right) {
		if (Object.hasOwn(right, key) && key !== "cache_control" && key !== "prompt_cache_breakpoint") rightCount++;
	}
	return leftCount === rightCount;
}

/** Only these stateless request dialects expose passive function definitions. */
function functionDialect(model: Model): boolean {
	return model.transport !== "pi-native" &&
		["anthropic-messages", "openai-completions", "openai-responses", "openai-codex-responses"].includes(model.api);
}

/** These declarations ask the caller for execution; hosted/native tools are deliberately excluded. */
function passiveTool(tool: unknown, api: Model["api"]): boolean {
	if (!wireObject(tool)) return false;
	if (api === "anthropic-messages") {
		return (tool.type === undefined || tool.type === "custom") && typeof tool.name === "string" && wireObject(tool.input_schema);
	}
	if (api === "openai-completions") return tool.type === "function" && wireObject(tool.function);
	if (tool.type === "namespace") return Array.isArray(tool.tools) && tool.tools.every((child) => passiveTool(child, api));
	return (tool.type === "function" || tool.type === "custom") && typeof tool.name === "string";
}

interface SharedPrefix {
	model: Model;
	dialect: string;
	systemPrompt: string[];
	tools: Tool[];
	wireTools: unknown;
	/** Provider-added formatting stays in the same request dialect; never copied across providers. */
	head: WireObject;
	messageField?: "messages" | "input";
	messages?: WireObject[];
}

class OptChat {
	private state: State = { kind: "starting" };
	private config: OptChatConfig | undefined;
	private compressor: Model | undefined;
	/** Compactions the compressor refused that were retried with the main model, this process. */
	private mainRetries = 0;
	private lastRequestRefusal: RequestRefusalReason | undefined;
	private awaitingRecovery?: Memory;
	private readonly pressure = new ContextPressure();
	private store: Store | undefined;
	private memory: Memory | undefined;
	private lastEvidence: { memory: Memory; upperBound: number; result: EvidenceResult } | undefined;
	private projectEvidence: ProjectEvidenceRegistration | undefined;
	private externalReadsOpen = false;
	/** Set once the tools are registered: the host rejects a second registration, so a reopened chat keeps them. */
	private toolsRegistered = false;
	/** These registered tools enforce their own byte limits; the ordinary text cap must not corrupt their envelopes. */
	private readonly unclippedTools = new Set<string>(TOOL_NAMES);
	/** Set once `chat_recall` is registered; a zero-hit `chat_search` suggests it only then. */
	private recallRegistered = false;
	/** Standing rules: present only when the rules gate is on and the session is ready. */
	private rules: RuleLedger | undefined;
	/** Triage jobs run one at a time in log order, each after its message is durable. */
	private triageChain: Promise<void> = Promise.resolve();
	/** Aborted when the memory closes: a triage still waiting on its judge is abandoned and never writes. */
	private triageAbort = new AbortController();
	/** The latest System One failure, bounded, for `/optchat status`. */
	private gateFailure: string | undefined;
	/** Per-gate judge calls, failures and outcomes, in memory, for `/optchat status` only. */
	private counts = new GateCounts();
	/** Per-gate judge spend, written as one counts-only `judgment` row per gate per minute. */
	private readonly spend = new GateSpend((row) => this.record(row));
	private ready: Promise<void> = Promise.resolve();
	/** A passive run stays passive through steering, retries and queued continuations. */
	private passiveRunOpen = false;
	/** Only one recovery open may run, even after its boundary was cancelled or timed out. */
	private leaseRetryAttempt: AbortController | undefined;
	private turn: Turn | undefined;
	private pending: Pending | undefined;
	/** Completed messages that arrived while no turn was open: logged after the next snapshot. */
	private held: AgentMessage[] = [];
	/** Messages created before activation or a session switch are prior history, never this chat. */
	private cutoff = Date.now();
	/** Messages already logged, or explicitly excluded as pre-recovery host history. */
	private readonly logged = new Set<string>();
	/** Full ordinary tool output captured before the live cap; consumed by its durable log entry. */
	private captured = new Map<string, string>();
	/** Null retains a consumed or ambiguous ID so it can never bind a later call. */
	private capturedCalls = new Map<string, PendingCall | null>();
	/** Keys queued for logging but not yet appended: each message is appended once, in queue order. */
	private readonly queued = new Set<string>();
	private logChain: Promise<void> = Promise.resolve();
	/** Chains of earlier sessions that may still be writing; awaited only at shutdown. */
	private priorLogChains: Promise<void>[] = [];
	private unpublish: (() => void) | undefined;
	private childStatus = "off";
	private childViewEnabled = false;
	/** Bumped at each publication: a snapshot of an older session generation never reads the live chat. */
	private childGeneration = 0;
	private ctx: ExtensionContext | undefined;
	private sharedPrefix: SharedPrefix | undefined;
	private readonly cache = new OptChatCacheCoordinator();
	/** Local payload mutations only: these observations do not attest provider cache acceptance or hits. */
	private lastMainCacheMode: OptChatCacheMode | undefined;
	/** What the stand-in did during the last settlement refusal, for its metrics row only. */
	private settleStats: { rescueCalls: number; rescuedLeaves: number; backoffMs: number } | undefined;
	/** The last recorded gate-bytes shape, so a host that assembles one request twice leaves one row. */
	private lastGateRow: { turn: number; shape: string } | undefined;
	private lastCompressorCacheMode: OptChatCacheMode | undefined;
	private cacheFence = new AbortController();
	/** Cancels main requests still waiting on compressor writers once their run moves on. */
	private mainWaits = new AbortController();

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly settleTimeoutMs: number,
		private readonly observe: (row: MetricRow, file: string | undefined) => void,
		/** The metric sink of a store: descriptor-relative to it unless OPTCHAT_METRICS_FILE redirects it. */
		private readonly metricsFile: (store: Pick<Store, "sidecarPath">) => string,
		private readonly policy: CompressorPolicy = {},
		private readonly judges: JudgeFactory = hostJudge,
		private readonly extractorFor: (ctx: ExtensionContext | undefined) => Extractor = hostExtractor,
	) {}

	/** Inactive sessions pass every host hook through unchanged: no view, no capture, no compaction answer. */
	get passive(): boolean {
		return this.state.kind === "inactive";
	}

	start(ctx: ExtensionContext): Promise<void> {
		this.ctx = ctx;
		this.cutoff = Date.now();
		this.ready = this.open(ctx, true).catch((error: unknown) => this.failOpening(error));
		return this.ready;
	}

	private async open(ctx: ExtensionContext, retryOnConflict = false): Promise<void> {
		const agentDirectory = this.pi.pi.getAgentDir();
		let config = readConfig(this.pi, defaultStoreDirectory(agentDirectory, ctx.cwd));
		this.config = config;
		const model = ctx.models.resolve(config.model);
		if (!model) {
			throw new Error(`compressor model "${config.model}" is not available (configure it or pass --optchat-model provider/id)`);
		}
		if (requiresNativeTools(model)) {
			throw new Error(`compressor model "${config.model}" requires native tools that cannot be disabled; choose a model with tool-free inference`);
		}
		this.compressor = model;
		const report = (message: string) => this.notify(message, "warning");
		let store: Store;
		try {
			store = await Store.open(config.directory, report);
		} catch (error) {
			// A live writer owns this directory: run without memory, as --no-optchat does. Other failures stay fail-closed.
			if (!(error instanceof StoreLeaseConflictError) || this.state.kind !== "starting") throw error;
			// Outside git with no --optchat-dir, a held global store falls back to this directory's own store.
			const held = config.directory;
			if (this.pi.getFlag("optchat-dir") !== undefined || held !== globalStoreDirectory(agentDirectory)) {
				this.inactivate(`${held} is in use by another session`, retryOnConflict);
				return;
			}
			config = { ...config, directory: fallbackStoreDirectory(agentDirectory, ctx.cwd) };
			this.config = config;
			try {
				store = await Store.open(config.directory, report);
			} catch (fallbackError) {
				if (!(fallbackError instanceof StoreLeaseConflictError) || this.state.kind !== "starting") throw fallbackError;
				this.inactivate(`${held} and ${config.directory} are in use by other sessions`, retryOnConflict);
				return;
			}
			this.notify(`OptChat: ${held} is in use by another session, so this session uses ${config.directory}.`, "info");
		}
		if (this.state.kind !== "starting") {
			await store.close();
			return;
		}
		try {
			this.activate(ctx, store, config, model);
		} catch (error) {
			if (this.store !== store) await store.close();
			throw error;
		}
	}

	/** Publish tools, memory and sidecars only after Store.open has acquired and replayed the store. */
	private activate(ctx: ExtensionContext, store: Store, config: OptChatConfig, model: Model): void {
		let rules: RuleLedger | undefined;
		let memory: Memory;
		this.observeStore(store);
		try {
			rules = config.gates.rules ? RuleLedger.open(() => store.sidecarPath(LEDGER_FILE)) : undefined;
			if (!this.toolsRegistered) {
				this.registerTools();
				if (config.gates.recall) this.registerRecall();
				if (config.evidence) this.registerEvidence();
				if (config.decisions) this.registerDecisions();
				if (config.workDiscovery) this.registerWorkDiscovery();
				if (Object.keys(config.projectStores).length > 0 && this.pi.getAllTools().some((tool) => tool.name === "chat_project_evidence")) throw new Error("chat_project_evidence is already registered");
				this.projectEvidence = registerProjectEvidenceTool(this.pi, config.projectStores, {}, () => {
					if (!this.externalReadsOpen) throw new Error("external evidence admission is closed");
					this.openMemory();
				});
				if (this.projectEvidence) this.unclippedTools.add("chat_project_evidence");
				this.toolsRegistered = true;
			}
			memory = new Memory(store, this.summarize, {
				nodeBytes: config.nodeBytes,
				viewBytes: config.viewBytes,
				jobs: config.jobs,
				tries: config.tries,
				rescue: this.outageFallback,
				onReady: () => this.checkRecovery(memory),
				report: (message) => this.notify(`OptChat compressor: ${message}`, "warning"),
				// With the value-score gate off, the compressor is never asked for a hint.
				hint: config.gates.valueScore ? (source, signal) => this.valueHintFor(source, signal) : undefined,
			});
		} catch (error) {
			rules?.close();
			throw error;
		}
		this.ctx = ctx;
		this.store = store;
		this.rules = rules;
		this.memory = memory;
		this.state = { kind: "ready" };
		this.externalReadsOpen = true;
		this.childViewEnabled = config.childView;
		if (config.childView) this.publishChildView(ctx);
		const status = this.memory.status();
		this.notify(
			`OptChat active: ${status.messages} messages in ${store.directory}; compressor ${model.provider}/${model.id}.`,
			"info",
		);
	}

	/** Retry the final startup path, never switch a cwd fallback session back to the global store. */
	private async retryStartupLease(ctx: ExtensionContext, state: Extract<State, { kind: "inactive" }>): Promise<void> {
		const retry = state.retry;
		if (!retry || this.passiveRunOpen) return;
		if (this.leaseRetryAttempt) {
			// A concurrent preflight must not pass through while the earlier one can still activate.
			this.leaseRetryAttempt.abort();
			return;
		}
		if (performance.now() < retry.after) return;
		const config = this.config!;
		const model = this.compressor!;
		const attempt = new AbortController();
		this.leaseRetryAttempt = attempt;
		const deadline = performance.now() + this.settleTimeoutMs;
		const { promise: cancelled, resolve: finish } = Promise.withResolvers<void>();
		attempt.signal.addEventListener("abort", () => finish(), { once: true });
		const timer = setTimeout(() => attempt.abort(), this.settleTimeoutMs);
		const current = () => !attempt.signal.aborted && this.state === state && performance.now() < deadline;
		const open = async () => {
			let store: Store | undefined;
			let activating = false;
			try {
				store = await Store.open(config.directory, (message) => {
					if (current()) this.notify(message, "warning");
				});
				if (!current()) return;
				// OMP timestamps the new prompt before preflight. Exclude the existing branch,
				// not everything older than Date.now(), which would also exclude the new prompt.
				for (const entry of ctx.sessionManager.getBranch()) {
					const message = branchEntryMessage(entry);
					if (message && stamp(message) >= this.cutoff) this.logged.add(keyOf(message));
				}
				if (!current()) return;
				activating = true;
				this.activate(ctx, store, config, model);
			} catch (error) {
				// Only typed lease contention from Store.open is retryable. Once we start publishing,
				// setup must finish or fail closed, never leave half-registered tools on a plain turn.
				if (activating || (current() && !(error instanceof StoreLeaseConflictError))) this.failOpening(error);
			} finally {
				try {
					// A late success can acquire the kernel lease but cannot publish memory or keep the lease.
					if (store && store !== this.store) await store.close();
				} catch (error) {
					this.notify(`OptChat could not close the recovery store: ${errorText(error)}`, "warning");
				}
				retry.after = performance.now() + retry.delay;
				retry.delay = Math.min(retry.delay * 2, LEASE_RETRY_MAX_MS);
				this.leaseRetryAttempt = undefined;
			}
		};
		try {
			await Promise.race([open(), cancelled]);
		} finally {
			clearTimeout(timer);
		}
	}

	private registerTools(): void {
		const taken = this.pi.getAllTools().filter((tool) => TOOL_NAMES.includes(tool.name));
		if (taken.length > 0) {
			throw new Error(`tool name ${taken.map((tool) => `"${tool.name}"`).join(", ")} is already registered`);
		}
		registerMemoryTools(this.pi, {
			zoom: (id, n, offset, depth) => this.withImages(this.openMemory().zoom(id, n, offset, depth), id, n, offset),
			date: (id) => this.openMemory().date(id),
			work: (name, offset) => this.workEnvelope(name, offset, Number.POSITIVE_INFINITY),
			search: (query, options) => this.openMemory().search(query, options),
		}, UNGUARDED, () => this.recallRegistered);
	}

	/** The recall gate's tool: a judge-guided scan of the best view lines that returns one stored message. Main sessions only. */
	private registerRecall(): void {
		if (this.pi.getAllTools().some((tool) => tool.name === "chat_recall")) {
			throw new Error('tool name "chat_recall" is already registered');
		}
		registerRecallTool(this.pi, (question, current, signal) => this.recallFor(question, current, signal));
		this.recallRegistered = true;
		this.unclippedTools.add("chat_recall");
	}

	/** Exact raw-log evidence with optional provider extraction; child views remain snapshot-bounded. */
	private registerEvidence(): void {
		if (this.pi.getAllTools().some((tool) => tool.name === "chat_evidence" || tool.name === "chat_explain")) {
			throw new Error('an OptChat evidence tool name is already registered');
		}
		const z = this.pi.zod;
		const params = z.object({});
		this.pi.registerTool<typeof params>({
			name: "chat_explain",
			label: "OptChat evidence explanation",
			description: "Explain the last local evidence query's snapshot, coverage and gaps. No model call; never treats an extracted occurrence as a verified answer.",
			parameters: params,
			approval: "read",
			loadMode: "essential",
			execute: async () => ({ content: [{ type: "text", text: this.explainEvidence() }] }),
		});
		registerEvidenceTool(this.pi, (question, current, signal) => {
			const memory = this.openMemory();
			const live = (): Memory => {
				if (this.state.kind !== "ready" || this.memory !== memory) throw new Error("OptChat memory is not open");
				return memory;
			};
			return this.evidenceText(live, question, memory.status().messages, signal, current);
		});
		this.unclippedTools.add("chat_evidence").add("chat_explain");
	}

	/** `chat_evidence` over messages below `upperBound`; every read first proves, through `live`, that the chat is still open. */
	private async evidenceText(
		live: () => Memory,
		question: string,
		upperBound: number,
		signal: AbortSignal | undefined,
		current?: ExtensionContext,
		allowExtraction = true,
	): Promise<string> {
		const reader: EvidenceMemory = {
			sourceIdentity: live(),
			assertLive: () => { live(); },
			page: (id, offset, maxBytes, maxTraversalBytes) => {
				live();
				if (!Number.isSafeInteger(id) || id < 0 || id >= upperBound) throw new Error("message is outside the evidence snapshot");
				const source = this.openStore().messages[id]!;
				return { ...readSourcePage(source, offset, maxBytes, maxTraversalBytes), kind: source.kind, metadata: source.metadata };
			},
		};
		const result = await gatherEvidence(reader, question, { upperBound, signal });
		const memory = live();
		signal?.throwIfAborted();
		this.lastEvidence = { memory, upperBound, result };
		const text = renderEvidence(question, result);
		const config = this.config!;
		if (!allowExtraction || !config.extract || result.passages.length === 0) return text;
		// The deterministic passages always stand; the extractor only adds a line after the trailer.
		const { state, placed } = extractionState(result.passages);
		const extraction = await this.extractorFor(current ?? this.ctx)(state, question, signal ?? new AbortController().signal);
		live();
		signal?.throwIfAborted();
		// No key: the extractor is simply absent, not a line on every call.
		if (extraction.kind === "off") return text;
		return `${text}\n${renderExtraction(state, placed, extraction, config.extractNull, question)}`;
	}

	private registerDecisions(): void {
		if (this.pi.getAllTools().some((tool) => tool.name === "chat_decisions")) throw new Error("chat_decisions is already registered");
		registerDecisionsTool(this.pi, async (question, mode, _current, signal) => {
			const memory = this.openMemory();
			const store = this.openStore();
			const upperBound = memory.status().messages;
			const result = await gatherDecisions({ page: (id, offset, maxBytes) => {
				if (this.openMemory() !== memory || id < 0 || id >= upperBound) throw new Error("decision source is outside the open snapshot");
				const source = store.messages[id]!;
				return { ...readSourcePage(source, offset, maxBytes), kind: source.kind, metadata: source.metadata };
			}, completedResult: (id) => {
				if (this.openMemory() !== memory || id < 0 || id >= upperBound) throw new Error("decision snapshot was revoked");
				const entry = store.messages[id];
				if (entry?.kind !== "echo" || entry.metadata?.toolOutcome !== "success" || entry.metadata.resultFor === undefined) return undefined;
				return { topic: `tool invocation ${entry.metadata.resultFor}`, start: 0, end: Buffer.byteLength(entry.text) };
			} }, question, { upperBound, signal });
			if (this.openMemory() !== memory) throw new Error("decision snapshot was revoked");
			signal?.throwIfAborted();
			return renderDecisions(question, result, mode);
		});
		this.unclippedTools.add("chat_decisions");
	}

	private registerWorkDiscovery(): void {
		if (this.pi.getAllTools().some((tool) => tool.name === "chat_work")) throw new Error("chat_work is already registered");
		registerWorkDiscoveryTool(this.pi, (query, _current, signal) => {
			const memory = this.openMemory();
			return discoverWork(this.openStore().messages, query, { upperBound: memory.status().messages, signal });
		});
		this.unclippedTools.add("chat_work");
	}

	private explainEvidence(): string {
		const memory = this.openMemory();
		const last = this.lastEvidence;
		if (!last || last.memory !== memory) return "[optchat explain] No evidence query in this open chat yet.";
		return `[optchat explain] snapshot: messages below ${last.upperBound}; returned ${last.result.passages.length} passages.\n${JSON.stringify(last.result.explanation, null, 2)}\nExtraction validates an occurrence only, not relevance, truth or current authority. A missing passage is not proof that the answer is absent.`;
	}

	private async recallFor(question: string, current: ExtensionContext | undefined, signal: AbortSignal | undefined): Promise<string> {
		const memory = this.openMemory();
		const config = this.config!;
		const ctx = current ?? this.ctx;
		const judging = ctx ? this.judgingFor(ctx, "recall") : undefined;
		// The tool stays registered, so tool definitions do not change with the judge; the call says why it did nothing.
		if (judging?.kind === "inactive") return `[optchat recall] inactive: ${INACTIVE_REASON}; use chat_search or zoom`;
		if (judging?.kind !== "judge") {
			this.gateFail("recall", "no judge candidate");
			throw new Error("chat_recall needs the judge role, which has no usable candidate; use chat_search or zoom");
		}
		const outcome = await recall(
			{
				viewLines: () => memory.viewLines(true),
				lineAt: (id, n) => memory.lineAt(id, n),
				page: (id) => memory.zoom(id, 1, 0),
				rank: (text, limit) => memory.rankMessages(text, { limit }),
			},
			{
				judge: judging.judge,
				question,
				min: config.gates.recallMin,
				k: config.gates.recallK,
				seeds: config.gates.recallSeeds,
				signal,
			},
		);
		this.counts.add("recall", outcome.kind === "found" ? "answered" : outcome.kind);
		if (outcome.kind === "failed") this.gateFail("recall", outcome.reason);
		return renderRecall(outcome);
	}

	/** Child sessions get a frozen read-only snapshot, revoked when this chat shuts down. */
	private publishChildView(ctx: ExtensionContext): void {
		this.unpublish?.();
		this.unpublish = undefined;
		const manager = ctx.sessionManager.getArtifactManager();
		if (!manager) {
			this.childStatus = "unavailable: this session has no artifact manager";
			return;
		}
		const memory = this.openMemory();
		const generation = ++this.childGeneration;
		this.unpublish = publishChildSource(manager, {
			owner: `parent chat generation ${generation}`,
			snapshot: () => this.childSnapshot(memory, generation),
		});
		this.childStatus = "published (read-only snapshot per subagent)";
	}

	private childSnapshot(memory: Memory, generation: number): ChildView {
		const live = (): Memory => {
			if (this.state.kind !== "ready" || this.memory !== memory || this.childGeneration !== generation) {
				throw new Error("the parent chat is closed");
			}
			return memory;
		};
		const upperBound = live().status().messages;
		const within = (id: number, n: number): void => {
			if (id + n > upperBound) throw new Error(`message ${id} is not in the parent snapshot (${upperBound} messages)`);
		};
		return {
			render: memory.render(),
			upperBound,
			zoom: (id, n, offset, depth) => {
				within(id, n);
				const page = this.withImages(live().zoom(id, n, offset, depth), id, n, offset);
				// A result logged after the snapshot is not part of it.
				if (page.result === undefined || page.result < upperBound) return page;
				const { result: _later, ...visible } = page;
				return visible;
			},
			date: (id) => {
				within(id, 1);
				return live().date(id);
			},
			work: (name, offset) => {
				live();
				return this.workEnvelope(name, offset, upperBound);
			},
			search: (query, options) => {
				// Hits come only from messages the snapshot already holds.
				return live().search(query, { ...options, before: Math.min(options.before ?? upperBound, upperBound) });
			},
			// Passages come only from messages the snapshot already holds.
			...(this.config?.evidence ? { evidence: (question: string, signal: AbortSignal | undefined) => this.evidenceText(live, question, upperBound, signal) } : {}),
			...(this.config?.childPack ? { evidencePack: (question: string, signal: AbortSignal | undefined) => this.evidenceText(live, question.slice(0, 1000), upperBound, signal, undefined, false) } : {}),
			warn: (message) => {
				live();
				this.notify(message, "warning");
			},
		};
	}

	private openStore(): Store {
		const store = this.store;
		if (this.state.kind !== "ready" || !store) throw new Error("OptChat store is not open");
		return store;
	}

	/** A durable image attachment, or an explicit label when the image cannot be stored. */
	private storeImage(part: ImageContent, index: number): ImageLabel {
		if (!isImageMime(part.mimeType)) return { text: "[image not stored: unsupported format]" };
		try {
			const descriptor = this.openStore().saveImage(part.data, part.mimeType);
			return { text: "[image]", attachment: { ...descriptor, order: index } };
		} catch (error) {
			return { text: `[image not stored: ${errorText(error)}]` };
		}
	}

	/** One page of a captured report, found by name among messages before `before`. */
	private workEnvelope(name: string, offset: number, before: number): WorkEnvelope {
		const store = this.openStore();
		const found = findWork(store.messages, name, before);
		if (!found) {
			const names = recentWorkNames(store.messages, before);
			const known = names.length === 0
				? "this chat holds no captured work yet"
				: `recent recorded work: ${names.join(", ")}`;
			const hint = /^(?:bg|job|task)_?\d+$/i.test(name)
				? " A host job id such as bg_N is not a work name; open work by the report's name or agent id."
				: "";
			throw new Error(`no captured work is recorded as "${name}".${hint} ${known}.`);
		}
		const page = this.withImages(store.readMessagePage(found.message.i, offset), found.message.i, 1, offset);
		return { page, messageId: found.message.i, source: found.work.source, completeness: found.work.completeness };
	}

	/** A record's first page carries its stored images in source order; later pages and summaries carry none. */
	private withImages<Page extends PageEnvelope>(page: Page, id: number, n: number, offset: number): Page {
		if (n !== 1 || offset !== 0) return page;
		const images = this.openStore().readMessageImages(id).map(({ attachment, data }) => ({ data, mimeType: attachment.mimeType }));
		return images.length === 0 ? page : { ...page, images };
	}

	private openMemory(): Memory {
		if (this.state.kind !== "ready" || !this.memory) throw new Error("OptChat memory is not open");
		return this.memory;
	}

	/** Compressor call: the host's shared system/tools, then its view, task and feedback. No tool executor is installed. */
	private readonly summarize: Summarize = (request, parentSignal) => {
		const signal = AbortSignal.any([parentSignal, this.cacheFence.signal]);
		const cancelled = () => new DOMException("Compressor call cancelled", "AbortError");
		if (signal.aborted) return Promise.reject(cancelled());
		const { promise, resolve: done, reject } = Promise.withResolvers<string>();
		// Shutdown must not wait on a provider that ignores cancellation.
		const cancel = () => reject(cancelled());
		signal.addEventListener("abort", cancel, { once: true });
		this.compress(request, signal)
			.then(done, reject)
			.finally(() => signal.removeEventListener("abort", cancel));
		return promise;
	};

	/** Metric-only: counts and timing of one completed compressor call; never its content. */
	private observeUsage(model: Model, reply: AssistantMessage, request: CompactionRequest, totalMs: number, waitMs: number): void {
		const total = reply.usage.cost.total;
		const sample = request.mergeSample;
		const measurable = sample && reply.stopReason === "stop" && !isProviderRefusal(reply)
			&& !reply.content.some(part => part.type === "toolCall");
		const replyBytes = measurable ? Buffer.byteLength(this.summaryText(reply).trim()) : 0;
		this.record({
			type: "compressor",
			at: new Date().toISOString(),
			model: `${model.provider}/${model.id}`,
			input: reply.usage.input,
			output: reply.usage.output,
			cacheRead: reply.usage.cacheRead,
			cacheWrite: reply.usage.cacheWrite,
			node: request.meta.node,
			attempt: request.meta.attempt,
			...(sample && replyBytes ? { mergeSample: { sourceBytes: sample.sourceBytes, level: sample.level, limitBytes: sample.limitBytes, replyBytes } } : {}),
			retry: request.meta.retry,
			waitMs: Math.round(waitMs),
			latencyMs: Math.max(0, Math.round(totalMs - waitMs)),
			costUsd: Number.isFinite(total) ? total : null,
			stopReason: reply.stopReason,
			error: reply.stopReason === "error" || reply.stopReason === "aborted" ? boundedProviderError(reply.errorMessage) : null,
		});
	}

	/**
	 * Records what the gates added to this request, in bytes. Sizes only: the price of a gate is the prompt bytes it
	 * adds to every request, which no other row measures.
	 */
	private recordGateBytes(turn: Turn, view: UserMessage, rules: number, block: readonly UserMessage[], prefetch: readonly UserMessage[]): void {
		const bytes = (list: readonly UserMessage[]): number => list.reduce((sum, message) => sum + (typeof message.content === "string"
			? utf8Length(message.content)
			: message.content.reduce((inner, part) => inner + (part.type === "text" ? utf8Length(part.text) : 0), 0)), 0);
		const row = { viewBytes: bytes([view]), rules, ruleBytes: bytes(block), prefetchBytes: bytes(prefetch) };
		// A host may assemble one request more than once: the same turn with the same sizes is one row, so summing
		// rows counts a turn once. A second assembly that differs, after a withdrawal for instance, is its own row.
		const shape = `${row.viewBytes}:${row.rules}:${row.ruleBytes}:${row.prefetchBytes}`;
		if (this.lastGateRow?.turn === turn.timestamp && this.lastGateRow.shape === shape) return;
		this.lastGateRow = { turn: turn.timestamp, shape };
		this.record({ type: "gate-bytes", at: new Date().toISOString(), ...row });
	}

	/** Appends one row to the store's metric sink. Best effort: a failed write is a warning and never stops the chat. */
	private record(row: MetricRow): void {
		const store = this.store;
		this.appendRow(row, () => (store === undefined ? undefined : this.metricsFile(store)));
	}

	private appendRow(row: MetricRow, locate: () => string | undefined): void {
		let file: string | undefined;
		try {
			file = locate();
		} catch {
			// Only a store that is closed or failed refuses its sidecar path, and it reported that itself: drop the row.
		}
		try {
			this.observe(row, file);
		} catch (error) {
			this.notify(`OptChat metrics: ${errorText(error)}`, "warning");
		}
	}

	/**
	 * Records the store's failed asynchronous writes and its close drain. `record` cannot: a failed or closing store
	 * refuses `Store.sidecarPath`. The observer's own resolver works until the store releases its directory.
	 */
	private observeStore(store: Store): void {
		store.setObserver((event, sidecarPath) => {
			const at = new Date().toISOString();
			const row: MetricRow = event.type === "close"
				? {
					type: "store-close",
					at,
					close: event.close,
					pendingRecords: event.pendingRecords,
					pendingViews: event.pendingViews,
					waitedMs: event.waitedMs,
					errors: event.errors,
				}
				: { type: "store-write", at, phase: event.phase, stream: event.stream, error: boundedProviderError(event.error) };
			this.appendRow(row, () => this.metricsFile({ sidecarPath }));
		});
	}

	private async compress(request: CompactionRequest, signal: AbortSignal): Promise<string> {
		const compressor = this.compressor;
		const ctx = this.ctx;
		if (!compressor || !ctx) throw new CompressorLocalError("Compressor model is not configured");
		let reply = await this.compressorReply(compressor, ctx, request, signal);
		if (isProviderRefusal(reply)) {
			const main = this.mainFallback(compressor, ctx);
			if (main) {
				// A cancelled original call never reaches the fallback: no send, no counter, no warning.
				signal.throwIfAborted();
				this.mainRetries++;
				this.notify(
					`OptChat: the compressor ${compressor.provider}/${compressor.id} refused a compaction; retrying it once with the main model ${main.provider}/${main.id}.`,
					"warning",
				);
				reply = await this.mainFallbackReply(main, ctx, request, signal, () => {
					this.notify(
						`OptChat: the main-model fallback ${main.provider}/${main.id} did not finish within ${MAIN_FALLBACK_DEADLINE_MS / 1000} s; committing an unsummarized stand-in.`,
						"warning",
					);
					return new CompressorRefusedError();
				});
			}
			// Still refused, or no distinct main model: Memory commits a source-derived stand-in for this node.
			if (isProviderRefusal(reply)) throw new CompressorRefusedError();
		}
		return this.summaryText(reply);
	}

	/**
	 * The main model as Memory's stand-in while the compressor's provider is down. A main model behind the same
	 * provider is not one: it likely shares the outage. Memory bounds the calls; each turn that uses them says so.
	 */
	private readonly outageFallback = (): StandIn | undefined => {
		const compressor = this.compressor;
		const ctx = this.ctx;
		const main = compressor && ctx ? this.mainFallback(compressor, ctx) : undefined;
		if (!compressor || !ctx || !main || main.provider === compressor.provider) return undefined;
		let announced = false;
		return async (request, jobSignal, admit) => {
			// Session changes and credential resets cancel it, as they cancel every compressor call.
			const signal = AbortSignal.any([jobSignal, this.cacheFence.signal]);
			if (!announced) {
				announced = true;
				this.notify(
					`OptChat: the compressor ${compressor.provider}/${compressor.id} is unavailable; the main model ${main.provider}/${main.id} is writing the summaries this turn needs (at most ${RESCUE_CALLS} calls).`,
					"warning",
				);
			}
			const reply = await this.mainFallbackReply(main, ctx, request, signal, () =>
				new Error(`${main.provider}/${main.id} did not finish within ${MAIN_FALLBACK_DEADLINE_MS / 1000} s`), admit);
			if (isProviderRefusal(reply)) throw new CompressorRefusedError();
			return this.summaryText(reply);
		};
	};

	/**
	 * A main-model fallback under one absolute wall deadline. The race is independent of the provider: an attempt
	 * that ignores its signal cannot hold the node open. `lapsed` makes the deadline's error; a cancelled parent
	 * stays a cancellation and never becomes a stand-in.
	 */
	private async mainFallbackReply(
		main: Model,
		ctx: ExtensionContext,
		request: CompactionRequest,
		parent: AbortSignal,
		lapsed: () => Error,
		admitSend?: () => boolean,
	): Promise<AssistantMessage> {
		parent.throwIfAborted();
		const lapse = new AbortController();
		const signal = AbortSignal.any([parent, lapse.signal]);
		const timer = setTimeout(() => lapse.abort(), MAIN_FALLBACK_DEADLINE_MS);
		const stopped = new Promise<never>((_, reject) => {
			signal.addEventListener(
				"abort",
				() => {
					if (parent.aborted) {
						reject(parent.reason);
						return;
					}
					reject(lapsed());
				},
				{ once: true },
			);
		});
		try {
			return await Promise.race([this.compressorReply(main, ctx, request, signal, admitSend), stopped]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** The live main model as a compaction fallback; none when it is the compressor, absent, or needs native tools. */
	private mainFallback(compressor: Model, ctx: ExtensionContext): Model | undefined {
		const main = ctx.model;
		if (!main || (main.provider === compressor.provider && main.id === compressor.id)) return undefined;
		return requiresNativeTools(main) ? undefined : main;
	}

	/**
	 * One admitted provider attempt with `model`. Admission, cache coordination and metering are identical for every
	 * model. `admitSend` has the last word right before each request, SDK retries included; false sends nothing.
	 */
	private async compressorReply(
		model: Model,
		ctx: ExtensionContext,
		request: CompactionRequest,
		signal: AbortSignal,
		admitSend?: () => boolean,
	): Promise<AssistantMessage> {
		const messages: LlmMessage[] = [
			{
				role: "user",
				// Same bytes as one block; split only at stable whole-line boundaries.
				content: [...viewBlocks(request.context, model), { type: "text", text: request.instruction }],
				timestamp: Date.now(),
			},
		];
		for (const turn of request.feedback) {
			messages.push(assistantReply(model, turn.reply), {
				role: "user",
				content: [{ type: "text", text: turn.instruction }],
				timestamp: Date.now(),
			});
		}
		let release: OptChatCacheRelease | undefined;
		const finish = (started = false) => {
			release?.(started);
			release = undefined;
		};
		const started = performance.now();
		// Time spent waiting before a send (admission, cache lease), over every provider attempt: reported apart from provider latency.
		let waitMs = 0;
		const waiting = async <T>(work: () => T | Promise<T>): Promise<T> => {
			const from = performance.now();
			try {
				return await work();
			} finally {
				waitMs += performance.now() - from;
			}
		};
		// Admission precedes every send. The first attempt is admitted here, before the request can be
		// dispatched on any provider path; later payloads (SDK retries) are admitted by onPayload.
		const selector = `${model.provider}/${model.id}`;
		signal.throwIfAborted();
		const admit = this.policy.admit?.bind(this.policy);
		const allowed = async () => {
			try {
				return !admit || await waiting(() => admit(selector));
			} catch {
				return false;
			}
		};
		if (admit && !(await allowed())) throw new CompressorLocalError("compressor call was not admitted");
		// Admission may have outlived a cancellation or deadline: an abandoned call sends nothing.
		signal.throwIfAborted();
		let admitted = true;
		let sends = 0;
		let retryAfterMs = 0;
		let responseStatus: number | undefined;
		// Provider clients retry below onPayload. For a gated call the first failed request or stream is the last one:
		// Memory's allowance decides what to send next. Aborting ends the client's own retry loop at once.
		const noRetry = new AbortController();
		/** The model answered or a request failed, so a further request in this call is a retry. */
		let answered = false;
		const transport = admitSend && transportFetch(model, undefined);
		const fetchOnce: FetchImpl | undefined = transport && Object.assign(
			async (...args: Parameters<FetchImpl>) => {
				if (answered) noRetry.abort();
				noRetry.signal.throwIfAborted();
				answered = true;
				const response = await transport(...args);
				// A successful side request, such as a token exchange, is not the model's answer: onResponse reports that.
				answered = !response.ok;
				if (answered) responseStatus = response.status;
				return response;
			},
			// Carries pi-ai's mark of a finished transport, so it is used as it is and not wrapped again.
			transport,
		);
		const notRetried = () => compressorFailure(model, responseStatus, "the request failed and is not retried", retryAfterMs);
		let reply = await completeSimple(
			model,
			{
				systemPrompt: this.beforeAgentStart(ctx.getSystemPrompt()).systemPrompt,
				messages,
				// Bootstrap has no tools: public enabled names are not the final host-visible list.
				// onPayload reuses only a compatible captured function-tool prefix.
			},
			{
				apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
				signal: fetchOnce ? AbortSignal.any([signal, noRetry.signal]) : signal,
				...(fetchOnce && { fetch: fetchOnce }),
				// Full independent context, never the main session's response chain or mutable state.
				statefulResponses: false,
				maxTokens: this.policy.maxTokens,
				reasoning: compressorReasoning(model, this.policy.maxTokens),
				onPayload: async (payload, payloadModel, attemptSignal) => {
					// Auth/provider retries must release their own previous attempt before waiting.
					finish();
					// After a 400, pi-ai may correct a parameter once; that is a new request. Any other repeat is not sent,
					// and the failed attempt's status stays for the error.
					if (admitSend && (sends > 1 || (sends === 1 && responseStatus !== 400))) noRetry.abort();
					noRetry.signal.throwIfAborted();
					answered = false;
					retryAfterMs = 0;
					responseStatus = undefined;
					// An abandoned attempt (cancelled or lapsed) is never counted, admitted, leased, or sent.
					signal.throwIfAborted();
					// The first payload is the attempt admitted above; each retry is admitted before its send.
					sends += 1;
					if (sends > 1) {
						admitted = await allowed();
						if (!admitted) throw new CompressorLocalError("compressor call was not admitted");
					}
					signal.throwIfAborted();
					const actualModel = payloadModel ?? model;
					const { payload: encoded, mode } = applyOptChatCache(this.alignPrefix(payload, actualModel, ctx), actualModel);
					this.lastCompressorCacheMode = mode;
					// This request's own onResponse/finally release the lease: the only correlated writer.
					release = await waiting(() => this.cache.acquire(encoded, actualModel, {
						signal: attemptSignal ? AbortSignal.any([signal, attemptSignal]) : signal,
					}));
					// The lease wait may have outlived the attempt: give it back before any send.
					if (signal.aborted) {
						finish();
						signal.throwIfAborted();
					}
					if (admitSend && !admitSend()) {
						finish();
						throw new Error("the turn that needed this summary stopped waiting");
					}
					return encoded;
				},
				onResponse: (response) => {
					answered = true;
					const ok = response.status >= 200 && response.status < 300;
					retryAfterMs = retryAfterHeader(response.headers);
					responseStatus = ok ? undefined : response.status;
					finish(ok);
				},
			},
		).catch((error: unknown) => {
			if (noRetry.signal.aborted && !signal.aborted) throw notRetried();
			if (signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
			if (!admitted) throw new CompressorLocalError("compressor call was not admitted");
			const status = wireObject(error) && typeof error.status === "number" ? error.status : responseStatus;
			const headers = wireObject(error) ? error.headers : undefined;
			const text = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
			throw compressorFailure(model, status, text, Math.max(retryAfterMs, retryAfterHeader(headers)));
		}).finally(() => finish());
		// A refused attempt was never sent: it is not a completed call and writes no metric line.
		if (!admitted) throw new CompressorLocalError("compressor call was not admitted");
		const stopped = noRetry.signal.aborted && !signal.aborted ? notRetried() : undefined;
		// The row records the provider's failure, not the abort that kept it from being repeated.
		if (stopped) reply = { ...reply, stopReason: "error", errorMessage: stopped.message };
		this.observeUsage(model, reply, request, performance.now() - started, waitMs);
		if (stopped) throw stopped;
		if (reply.stopReason === "aborted") throw new DOMException(`${model.provider}/${model.id} request was aborted`, "AbortError");
		if (reply.stopReason === "error" && !isProviderRefusal(reply)) {
			throw compressorFailure(model, reply.errorStatus ?? responseStatus, reply.errorMessage, retryAfterMs);
		}
		return reply;
	}

	/** Compressor tool calls are never summaries. No tool calls are dispatched. */
	private summaryText(reply: AssistantMessage): string {
		if (reply.stopReason === "toolUse" || reply.content.some((part) => part.type === "toolCall")) {
			throw new CompressorLocalError("Compressor returned a tool call instead of a summary; no tool calls were dispatched");
		}
		return reply.content
			.filter((part): part is TextContent => part.type === "text")
			.map((part) => part.text)
			.join("");
	}

	/** An invalidation fingerprint only; never used as compressor tool exposure. */
	private activeToolSnapshot(model: Model): Tool[] | undefined {
		// ToolInfo lacks visibility, examples and native/custom metadata. Compare
		// its public subset, but send only the host's actually encoded tool list.
		if (!functionDialect(model)) return undefined;
		const tools = new Map(this.pi.getAllTools().map((tool) => [tool.name, tool]));
		return this.pi.getActiveTools().flatMap((name) => {
			const tool = tools.get(name);
			return tool ? [{ name: tool.name, description: tool.description, parameters: tool.parameters }] : [];
		});
	}

	/** Public ToolInfo omits custom formats/examples, so retain the host's encoded prefix when safe. */
	private capturePrefix(payload: unknown, model: Model, ctx: ExtensionContext): void {
		this.sharedPrefix = undefined;
		if (!functionDialect(model) || !wireObject(payload) || payload.previous_response_id != null) return;
		const tools = payload.tools;
		if (tools !== undefined && (!Array.isArray(tools) || !tools.every((tool) => passiveTool(tool, model.api)))) return;
		const head: WireObject = {};
		if (Object.hasOwn(payload, "system")) head.system = payload.system;
		if (Object.hasOwn(payload, "instructions")) head.instructions = payload.instructions;
		let messages: WireObject[] | undefined;
		let messageField: "messages" | "input" | undefined;
		if (model.api !== "anthropic-messages") {
			messageField = model.api === "openai-completions" ? "messages" : "input";
			const items = payload[messageField];
			if (!Array.isArray(items)) return;
			messages = [];
			for (const message of items) {
				if (!wireObject(message) || (message.role !== "system" && message.role !== "developer")) break;
				messages.push(message);
			}
		}
		this.sharedPrefix = {
			model,
			dialect: dialectKey(model),
			systemPrompt: ctx.getSystemPrompt().slice(),
			tools: this.activeToolSnapshot(model) ?? [],
			wireTools: structuredClone(tools),
			head: structuredClone(head),
			messageField,
			messages: messages && structuredClone(messages),
		};
	}

	private alignPrefix(payload: unknown, model: Model, ctx: ExtensionContext): unknown {
		const prefix = this.sharedPrefix;
		if (!prefix || !ctx.model || !functionDialect(model) || !wireObject(payload) || payload.previous_response_id != null ||
			prefix.dialect !== dialectKey(model) || prefix.dialect !== dialectKey(ctx.model) || prefix.model.id !== ctx.model.id) return payload;
		const prompt = this.beforeAgentStart(ctx.getSystemPrompt()).systemPrompt;
		if (prompt.length !== prefix.systemPrompt.length || prompt.some((block, index) => block !== prefix.systemPrompt[index])) return payload;
		const tools = this.activeToolSnapshot(model) ?? [];
		if (tools.length !== prefix.tools.length || tools.some((tool, index) => {
			const previous = prefix.tools[index]!;
			return tool.name !== previous.name || tool.description !== previous.description || tool.parameters !== previous.parameters;
		})) return payload;
		// Require exact encoded prefix equality except cache metadata. Reasoning and
		// compat.whenThinking can relocate the prompt between heads and messages;
		// replay must reject that relocation rather than override the destination encoder.
		const hasSystem = Object.hasOwn(prefix.head, "system");
		const hasInstructions = Object.hasOwn(prefix.head, "instructions");
		if (hasSystem !== Object.hasOwn(payload, "system") || hasInstructions !== Object.hasOwn(payload, "instructions")) return payload;
		if (hasSystem && !sameWireValue(prefix.head.system, payload.system)) return payload;
		if (hasInstructions && !sameWireValue(prefix.head.instructions, payload.instructions)) return payload;
		let items: unknown[] | undefined;
		let prefixEnd = 0;
		if (prefix.messages && prefix.messageField) {
			const destination = payload[prefix.messageField];
			if (!Array.isArray(destination)) return payload;
			while (prefixEnd < destination.length) {
				const message: unknown = destination[prefixEnd];
				if (!wireObject(message) || (message.role !== "system" && message.role !== "developer")) break;
				if (!sameWireValue(prefix.messages[prefixEnd], message)) return payload;
				prefixEnd++;
			}
			if (prefixEnd !== prefix.messages.length) return payload;
			items = destination;
		}
		// All prefix validation precedes aligned copies and tool injection.
		const aligned: WireObject = { ...payload, ...structuredClone(prefix.head) };
		// Captured declarations go only to a destination whose own encoder would emit the
		// same ones; otherwise the compressor keeps its tool-free bootstrap encoding.
		if (sharedToolsAllowed(prefix.model, model)) {
			if (prefix.wireTools === undefined) delete aligned.tools;
			else aligned.tools = structuredClone(prefix.wireTools);
		}
		if (prefix.messages && prefix.messageField && items) {
			aligned[prefix.messageField] = [...structuredClone(prefix.messages), ...items.slice(prefixEnd)];
		}
		return aligned;
	}

	private notify(message: string, type: "info" | "warning" | "error"): void {
		try {
			this.ctx?.ui.notify(message, type);
		} catch {
			// Notifications are best effort; refusals are enforced by abort, not by the message.
		}
	}

	private fail(reason: string): void {
		if (this.state.kind === "closed") return;
		this.state = { kind: "failed", reason };
		this.unpublish?.();
		this.unpublish = undefined;
		this.externalReadsOpen = false;
		this.projectEvidence?.reset();
		this.notify(reason, "error");
	}

	private failOpening(error: unknown): void {
		this.fail(`OptChat is off for this session: ${errorText(error)}. Every prompt will be refused until restart.`);
	}

	/** A live writer keeps this session passive; only a startup conflict gets a retry schedule. */
	private inactivate(reason: string, retryOnConflict: boolean): void {
		this.state = {
			kind: "inactive",
			reason,
			retry: retryOnConflict ? { after: performance.now() + LEASE_RETRY_MIN_MS, delay: LEASE_RETRY_MIN_MS * 2 } : undefined,
		};
		this.notify(`OptChat is inactive: ${reason}. Use --optchat-dir for a separate memory.`, "warning");
		// The notice is UI-only: the session log keeps why this session ran without memory.
		try {
			this.pi.appendEntry(INACTIVE_ENTRY, { reason, directory: this.config?.directory ?? null });
		} catch (error) {
			this.notify(`OptChat could not record in the session log why it is inactive: ${errorText(error)}`, "warning");
		}
	}

	/** A refused prompt is itself queued for append. Don't announce readiness until it too has a leaf. */
	private checkRecovery(memory: Memory): void {
		if (!memory || memory !== this.awaitingRecovery) return;
		const chain = this.logChain;
		void chain.then(() => {
			if (this.awaitingRecovery !== memory || this.memory !== memory || this.state.kind !== "ready") return;
			if (chain !== this.logChain) return this.checkRecovery(memory);
			if (memory.readiness().missingLeaves !== 0) return;
			this.awaitingRecovery = undefined;
			this.notify("OptChat: summaries are ready. You can resend your unanswered request. Nothing was resent automatically.", "info");
		});
	}

	/** The only supported way to stop a request from a context hook: abort the run, send nothing. */
	private refuse(ctx: ExtensionContext, reason: RequestRefusalReason, notice: string, hostMessages: number, resend = false): ContextEventResult {
		ctx.abort();
		this.lastRequestRefusal = reason;
		const blocked = reason === "summary-failed" || reason === "settle-timeout";
		const queue = blocked ? this.memory?.readiness() : undefined;
		const settle = blocked ? this.settleStats : undefined;
		if (blocked) this.settleStats = undefined;
		// A background report or host notice has nobody to resend it.
		if (blocked && resend && this.memory) {
			this.awaitingRecovery = this.memory;
			this.checkRecovery(this.memory);
		}
		this.record({
			type: "request-refusal",
			...(queue && { readiness: {
				state: queue.state, missingLeaves: queue.missingLeaves, queuedMerges: queue.queuedMerges, capacity: queue.capacity,
			} }),
			...(settle && { settle }),
			at: new Date().toISOString(),
			reason,
			hostMessages,
			openTurn: this.turn !== undefined,
			hasRecoveryPointer: this.turn?.firstId !== undefined,
			priorInTurnCut: this.turn?.cut === true,
		});
		this.notify(notice, "error");
		return { messages: [] };
	}

	// --- host events -----------------------------------------------------------------

	/** This hook also runs for dequeued steering, so it is not by itself proof of a fresh boundary. */
	preparePrompt(systemPrompt: string[], ctx: ExtensionContext): { systemPrompt: string[] } | Promise<{ systemPrompt: string[] } | undefined> | undefined {
		const state = this.state;
		if (state.kind === "inactive") {
			return this.retryStartupLease(ctx, state).then(() => this.state.kind === "ready" ? this.beforeAgentStart(systemPrompt) : undefined);
		}
		return this.beforeAgentStart(systemPrompt);
	}

	agentStart(): void {
		if (!this.passive) return;
		this.passiveRunOpen = true;
		this.leaseRetryAttempt?.abort();
	}

	async beforeProviderRequest(payload: unknown, ctx: ExtensionContext): Promise<unknown> {
		if (!ctx.model) {
			this.lastMainCacheMode = undefined;
			return undefined;
		}
		this.capturePrefix(payload, ctx.model, ctx);
		const { payload: encoded, mode } = applyOptChatCache(payload, ctx.model);
		this.lastMainCacheMode = mode;
		if (!this.turn || ctx.isIdle()) return encoded;
		// Public host hooks carry no request identity: side requests share them, and
		// retries or advisors report responses without a matching request event. A
		// main request therefore never claims a writer lease; it only waits for the
		// compressor writers already covering its prefix.
		const signal = AbortSignal.any([this.mainWaits.signal, this.cacheFence.signal]);
		try {
			const route = ctx.model.provider === "codex-lb" ? "codex-lb" : "other";
			const start = performance.now();
			const wait = await this.cache.wait(encoded, ctx.model, { signal });
			if (!signal.aborted) this.record({
				type: "cache-hook", at: new Date().toISOString(), mode, route, wait,
				waitMs: Math.round(performance.now() - start),
			});
		} catch (error) {
			if (!signal.aborted) throw error;
		}
		return encoded;
	}

	private releaseMainWaits(): void {
		this.mainWaits.abort();
		this.mainWaits = new AbortController();
	}

	resetCacheFence(): void {
		this.releaseMainWaits();
		this.cacheFence.abort();
		this.cache.clear();
		this.cacheFence = new AbortController();
		this.sharedPrefix = undefined;
		this.lastMainCacheMode = undefined;
		this.lastCompressorCacheMode = undefined;
	}

	beforeAgentStart(systemPrompt: string[]): { systemPrompt: string[] } {
		return { systemPrompt: systemPrompt.includes(SYSTEM_BLOCK) ? systemPrompt : [...systemPrompt, SYSTEM_BLOCK] };
	}

	async context(messages: AgentMessage[], ctx: ExtensionContext): Promise<ContextEventResult | undefined> {
		const deadline = Date.now() + this.settleTimeoutMs;
		try {
			// A side turn is not this chat's turn: it passes through before any turn, pending, log or cutoff use.
			if (this.state.kind === "ready" && this.isSideTurn(messages, ctx)) return undefined;
			if (this.state.kind === "starting") await this.waitForStart(deadline);
			// A plain request got here without recovery. A concurrent preflight must not
			// publish memory later and change the request halfway through this run.
			if (this.state.kind === "inactive") {
				this.leaseRetryAttempt?.abort();
				return undefined;
			}
			const memory = this.requireReady();
			const active = new Set(this.pi.getActiveTools());
			if (!TOOL_NAMES.every((name) => active.has(name))) {
				throw new Refusal("tools-inactive", `OptChat refused the request: the ${TOOL_NAMES.join(", ")} tools are not active in this session.`);
			}
			let turn = this.turn;
			if (!turn) {
				turn = await this.openTurn(messages, ctx, memory, deadline);
				// Abandoned by the host (cancelled or superseded): it ignores this result.
				if (!turn) return { messages: [] };
			}
			// Messages logged since the turn opened (message_end, tool_result) are durable and their
			// bookkeeping (the turn's first stored ID, call links) is applied before the host continues.
			await this.logChain;
			const tail = this.turnTail(messages, turn);
			if (!tail) {
				// Live steering converts only the queued steering batch, for a request that already carries the view.
				if (messages.length > 0 && messages.every((message) => message.role === "user" || message.role === "custom")) {
					return undefined;
				}
				turn.lost = true;
				throw new Refusal("turn-missing", "OptChat refused the request: this turn's messages are missing from the host context.");
			}
			// It was another list that did not hold the turn: a late run end must not close it.
			turn.lost = false;
			const partition = viewPartition(ctx.model);
			if (turn.partition !== partition) {
				// A model switch may change only block boundaries, never the frozen view bytes.
				turn.blocks = viewBlocks(turn.blocks.map((block) => block.text).join(""), ctx.model);
				turn.partition = partition;
			}
			// Agent-started runs (background reports in an idle session) skip before_agent_start, so the
			// memory instructions may be absent from the system prompt: carry them in front of the view.
			const view: UserMessage = {
				role: "user",
				content: ctx.getSystemPrompt().includes(SYSTEM_BLOCK)
					? turn.blocks
					: [{ type: "text", text: `${SYSTEM_BLOCK}\n\n` }, ...turn.blocks],
				timestamp: turn.timestamp,
			};
			// Filter after openTurn's awaits: a withdrawal can settle while prefetch is pending.
			// Keep only the original snapshot's identities, never rules added during this turn.
			const rules = turn.rules.filter((rule) => this.rules?.has(rule.id));
			const extra: UserMessage[] = rules.length > 0
				? [{ role: "user", content: [{ type: "text", text: renderRules(rules) }], timestamp: turn.timestamp }]
				: [];
			// openTurn awaits prefetch. A session switch meanwhile reset the sample: a stale turn must not restore it.
			const warning = this.turn === turn ? this.pressure.observe(ctx, turn.viewBytes, tail) : undefined;
			if (warning) this.notify(warning, "warning");
			this.recordGateBytes(turn, view, rules.length, extra, turn.extra);
			return { messages: [view, ...extra, ...turn.extra, ...tail] };
		} catch (error) {
			const reason = error instanceof Refusal ? error.message : `OptChat refused the request: ${errorText(error)}`;
			if (!(error instanceof Refusal) && this.state.kind === "ready") this.fail(reason);
			return this.refuse(ctx, error instanceof Refusal ? error.reason : "unexpected-error", reason, messages.length, error instanceof Refusal && error.resend);
		}
	}

	/** A side request uses a snapshot of the session, but its own messages never enter the branch. */
	private isSideTurn(messages: AgentMessage[], ctx: ExtensionContext): boolean {
		const tail = messages.slice(this.unloggedStart(messages));
		const first = tail[0];
		if (!first) return false;
		// OMP 19.7 shares this hook with Auto-Learn's private agent, but not its agent_end.
		// Every tool iteration replays the same nudge. Never open a main turn on it.
		const capture = first.role === "custom" && first.customType === "autolearn-nudge" &&
			first.attribution === "agent" && first.display === false &&
			tail.every((message, index) => index === 0 || message.role === "assistant" || message.role === "toolResult");
		const recap = tail.every(
			(message) => (message.role === "developer" || message.role === "user") && message.attribution === "agent",
		);
		if (!capture && !recap) return false;
		const keys = new Set(tail.map(keyOf));
		return !ctx.sessionManager.getBranch().some((entry) => {
			const message = branchEntryMessage(entry);
			return message !== undefined && keys.has(keyOf(message));
		});
	}

	/**
	 * Index where the unlogged suffix starts: the new prompt batch and the host context queued with it. A host
	 * compaction summary ends it: it stands in for dropped history, so it is never chat input and never logged.
	 */
	private unloggedStart(messages: AgentMessage[]): number {
		let start = messages.length;
		while (start > 0) {
			const message = messages[start - 1]!;
			if (message.role === "compactionSummary" || stamp(message) < this.cutoff || this.logged.has(keyOf(message))) break;
			start--;
		}
		return start;
	}

	private async waitForStart(deadline: number): Promise<void> {
		let timer: Timer | undefined;
		const timeout = new Promise<void>((done) => {
			timer = setTimeout(done, Math.max(0, deadline - Date.now()));
		});
		try {
			await Promise.race([this.ready, timeout]);
		} finally {
			clearTimeout(timer);
		}
	}

	private requireReady(): Memory {
		switch (this.state.kind) {
			case "ready":
				if (this.memory) return this.memory;
				break;
			case "failed":
				throw new Refusal("memory-failed", this.state.reason);
			case "inactive":
				throw new Refusal("memory-inactive", `OptChat refused the request: ${this.state.reason}.`);
			case "starting":
				throw new Refusal("memory-opening", "OptChat refused the request: memory is still opening.");
			case "closed":
				break;
		}
		throw new Refusal("memory-closed", "OptChat refused the request: memory is closed.");
	}

	/** The open turn's messages in this host list; undefined when the list does not hold the turn. */
	private turnTail(messages: AgentMessage[], turn: Turn): AgentMessage[] | undefined {
		const anchor = turn.first ?? turn.after;
		if (!anchor) return messages;
		const at = this.find(messages, anchor);
		// A compaction cut inside the turn leaves a summary that points at the log.
		const marker = this.inTurnMarker(messages, turn, at < 0 ? messages.length : at);
		if (marker >= 0) turn.cut = true;
		// The cut dropped the anchor: the turn goes on from that summary.
		if (at < 0) return marker < 0 ? undefined : messages.slice(marker);
		if (marker < 0) return messages.slice(turn.first ? at : at + 1);
		// A rollover shows the latest request again behind the summary, without the cut steps after it. The summary takes
		// their place, so that the request does not look unanswered.
		const rest = messages.slice(at + 1);
		return turn.first ? [messages[at]!, messages[marker]!, ...rest] : [messages[marker]!, ...rest];
	}

	/** Index of the newest in-turn compaction summary of `turn` before `end`; -1 without one. */
	private inTurnMarker(messages: AgentMessage[], turn: Turn, end: number): number {
		if (turn.firstId === undefined) return -1;
		const head = inTurnMarkerHead(turn.firstId);
		for (let index = end - 1; index >= 0; index--) {
			const message = messages[index]!;
			if (message.role === "compactionSummary" && message.summary.startsWith(head)) return index;
		}
		return -1;
	}

	/**
	 * Memory ids from the first to the last of `messages` that the log holds for `turn`: its replies and tool results, and
	 * the user messages sent while it ran. A stopped reply did nothing, and a message that is not durable has no id yet.
	 */
	private spanAmong(messages: Iterable<AgentMessage | undefined>, turn: Turn): CutSpan | undefined {
		let first = Number.POSITIVE_INFINITY;
		let last = -1;
		let userOnly = true;
		for (const message of messages) {
			const span = message && !isStoppedReply(message) ? turn.spans?.get(keyOf(message)) : undefined;
			if (!message || !span) continue;
			if (isStep(message)) userOnly = false;
			first = Math.min(first, span.first);
			last = Math.max(last, span.last);
		}
		return last < 0 ? undefined : { first, last, userOnly };
	}

	/** Hash only messages with the target's timestamp: host lists hold the whole session history. */
	private find(messages: AgentMessage[], target: Mark): number {
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index]!;
			if (stamp(message) === target.stamp && keyOf(message) === target.key) return index;
		}
		return -1;
	}

	/** Settle, snapshot the view, then log the turn's new messages: in that order. */
	private async openTurn(
		messages: AgentMessage[],
		ctx: ExtensionContext,
		memory: Memory,
		deadline: number,
	): Promise<Turn | undefined> {
		this.awaitingRecovery = undefined;
		// Context calls are sequential: an unfinished earlier wait was abandoned by the host.
		if (this.pending) this.supersede(this.pending);
		// Messages completed before this turn are durable, marked logged and in the view before it is rendered.
		await this.logChain;
		// The new prompt batch and the host context queued with it: everything after the last logged message.
		const start = this.unloggedStart(messages);
		const tail = messages.slice(start);
		const job: Pending = { controller: new AbortController(), tail, superseded: false, abandoned: false };
		this.pending = job;
		const timer = setTimeout(() => job.controller.abort(), Math.max(0, deadline - Date.now()));
		// No signal reaches context handlers; an idle session means the host stopped this run.
		const watch = setInterval(() => {
			if (!ctx.isIdle()) return;
			job.abandoned = true;
			job.controller.abort();
		}, IDLE_POLL_MS);
		let settled: boolean;
		const before = memory.status();
		try {
			settled = await memory.settle(job.controller.signal);
		} finally {
			clearTimeout(timer);
			clearInterval(watch);
			if (this.pending === job) this.pending = undefined;
		}
		if (job.superseded) return undefined;
		if (!settled) {
			// Durable and unanswered: the next turn's snapshot holds it.
			this.logNew(tail);
			// The idle poll runs every IDLE_POLL_MS. A summary failure can end the wait before the poll sees a cancelled run.
			if (job.abandoned || ctx.isIdle()) return undefined;
			if (this.state.kind !== "ready") throw new Refusal("memory-closed", "OptChat refused the request: memory is closed.");
			const resend = tail.some((message) => message.role === "user");
			const after = memory.status();
			const written = after.rescuedLeaves - before.rescuedLeaves;
			this.settleStats = {
				rescueCalls: after.rescueCalls - before.rescueCalls,
				rescuedLeaves: written,
				backoffMs: after.backoffMs,
			};
			// Finished summaries are saved, so a resend gets a new allowance and a smaller backlog.
			const advice = written > 0
				? `The main model wrote ${written} summaries in place of the unavailable compressor; ${memory.readiness().missingLeaves} are still missing. Resend to continue.`
				: after.rescueCalls > before.rescueCalls
					? "The compressor provider is unavailable, and the main model did not finish any summary either. Check /optchat status before resending."
					: undefined;
			// A failed summary ends this wait without waiting for the next compressor attempt.
			if (!job.controller.signal.aborted) {
				throw new Refusal(
					"summary-failed",
					"OptChat: a memory summary failed, so nothing was sent. Your message is saved in the chat log, unanswered. " +
						(advice ?? (memory.readiness().state === "provider-unavailable"
							? "The compressor provider is unavailable. Check /optchat status before resending."
							: "Check /optchat status for a local failure before resending.")),
					resend,
				);
			}
			throw new Refusal(
				"settle-timeout",
				`OptChat: the memory summaries were not ready after ${Math.round(this.settleTimeoutMs / 1000)} s, so nothing was sent. ` +
					"Your message is saved in the chat log, unanswered. Compression continues in the background. " +
					(advice ?? "Check /optchat status before resending."),
				resend,
			);
		}
		const first = tail[0];
		const rendered = memory.render();
		const viewBytes = Buffer.byteLength(rendered);
		const blocks = viewBlocks(rendered, ctx.model);
		const timestamp = first ? stamp(first) : Date.now();
		this.logNew(tail);
		const partition = viewPartition(ctx.model);
		const rules = this.rules?.active() ?? [];
		const turn: Turn = first
			? { blocks, viewBytes, partition, timestamp, rules, extra: [], first: mark(first) }
			: { blocks, viewBytes, partition, timestamp, rules, extra: [], after: start > 0 ? mark(messages[start - 1]!) : undefined };
		this.turn = turn;
		// Durable before the host continues: the turn's logged messages and its first stored ID
		// must exist for a host compaction that runs before the provider request.
		await this.logChain;
		// What is logged from here on came during the turn, not in the batch that opened it.
		turn.spans = new Map();
		// Freeze additions and prefetch with the view; context drops any rules retired during this await.
		turn.extra = await this.extraFor(tail, memory, ctx, deadline, timestamp);
		return turn;
	}

	private supersede(job: Pending): void {
		job.superseded = true;
		// Durable before the next turn's snapshot: the cancelled message stays in the log, unanswered.
		this.logNew(job.tail);
		job.controller.abort();
	}

	/** Log `messages`, then whatever completed while no turn was open. */
	private logNew(messages: readonly AgentMessage[]): void {
		for (const message of messages) this.logMessage(message);
		for (const message of this.held.splice(0)) this.logMessage(message);
	}

	/** Queue one message's durable entries. The cutoff and the full output are fixed now, at queue time. */
	private logMessage(message: AgentMessage): void {
		if (stamp(message) < this.cutoff) return;
		const key = keyOf(message);
		if (this.logged.has(key) || this.queued.has(key)) return;
		this.queued.add(key);
		const at = stamp(message);
		const captured = this.captured;
		const full = message.role === "toolResult" ? captured.get(message.toolCallId) : undefined;
		// Retain this epoch across async artifact reads; session switches replace the map.
		const calls = this.capturedCalls;
		const capture: Capture = {
			full: () => full,
			image: (part, index) => this.storeImage(part, index),
			artifacts: this.ctx?.sessionManager,
		};
		this.enqueue(async (memory) => {
			const date = Number.isFinite(at) ? new Date(at) : undefined;
			let typed: { source: number; text: string } | undefined;
			// An entry still queued at a session switch belongs to no turn of the new session, which may be open by now.
			const turn = this.capturedCalls === calls ? this.turn : undefined;
			const spans = turn?.spans;
			const opens = turn?.first?.key === key;
			if (opens) turn.begun = true;
			const pending = message.role === "toolResult" ? calls.get(message.toolCallId) : undefined;
			const resultFor = message.role === "toolResult" && pending?.toolName === message.toolName
				? pending.messageId : undefined;
			for (const entry of await entriesOf(message, capture)) {
				const metadata: MessageMetadata | undefined = resultFor === undefined ? entry.metadata : {
					...entry.metadata, resultFor,
					...(entry.kind === "echo" && message.role === "toolResult" && typeof message.isError === "boolean"
						? { toolOutcome: message.isError ? "error" as const : "success" as const } : {}),
				};
				const stored = await memory.appendAsync(entry.kind, entry.text, entry.at === undefined ? date : new Date(entry.at), metadata);
				if (entry.call && entry.call.id.length > 0) {
					calls.set(entry.call.id, calls.has(entry.call.id) ? null : { messageId: stored.i, toolName: entry.call.name });
				}
				// The turn's first stored entry: `first` itself, or the next message when `first` (or a turn with none) stores nothing.
				if (turn && turn.firstId === undefined && (turn.begun || !turn.first)) turn.firstId = stored.i;
				// A user message that begins the turn is already named as its start.
				if (isStep(message) || (entry.kind === "user" && stored.i !== turn?.firstId)) {
					spans?.set(key, { first: spans.get(key)?.first ?? stored.i, last: stored.i });
				}
				// Only a user's own text can state a rule. Skill prompts, reports and agent-authored messages never reach here as role user.
				if (message.role === "user" && entry.kind === "user") typed = { source: stored.i, text: entry.text };
			}
			if (message.role === "toolResult") {
				captured.delete(message.toolCallId);
				if (calls.has(message.toolCallId)) calls.set(message.toolCallId, null);
			}
			this.queued.delete(key);
			this.logged.add(key);
			// Triage starts only now: the message is durable, and the chain keeps log order.
			if (typed && this.rules && this.ctx) this.queueTriage(typed.source, typed.text, this.ctx);
		});
	}

	/**
	 * Appends run one at a time, in queue order. A task belongs to the memory open when it was queued: after a reset it
	 * never writes to the next one. A failed append stops logging; later tasks never run.
	 */
	private enqueue(task: (memory: Memory) => Promise<void>): void {
		const memory = this.memory;
		this.logChain = this.logChain
			.then(() => (memory !== undefined && this.memory === memory && this.state.kind === "ready" ? task(memory) : undefined))
			.catch((error: unknown) => {
				this.fail(`OptChat stopped logging: ${errorText(error)}. Every prompt will be refused until restart.`);
			});
	}

	/** A completed message is durable at once, unless a fresh turn still needs its snapshot first. */
	messageEnd(message: AgentMessage): void {
		if (message.role === "assistant") this.releaseMainWaits();
		if (this.state.kind !== "ready" || stamp(message) < this.cutoff) return;
		try {
			if (this.turn) this.logMessage(message);
			else if (!this.logged.has(keyOf(message))) this.held.push(message);
		} catch (error) {
			this.fail(`OptChat stopped logging: ${errorText(error)}. Every prompt will be refused until restart.`);
		}
	}

	/** The returned promise settles once every queued entry, including an earlier session's pending work, is durable. */
	agentEnd(messages: AgentMessage[], willContinue: boolean): Promise<void> {
		if (!willContinue) this.passiveRunOpen = false;
		this.endTurn(messages, willContinue);
		const prior = this.priorLogChains;
		if (prior.length === 0) return this.logChain;
		return Promise.all([...prior, this.logChain]).then(() => undefined);
	}

	private endTurn(messages: AgentMessage[], willContinue: boolean): void {
		if (this.state.kind !== "ready") return;
		try {
			const turn = this.turn;
			if (turn) {
				const tail = this.turnTail(messages, turn);
				// A late notice from an earlier run: this turn is not in its messages.
				if (!tail && !turn.lost) return;
				for (const message of tail ?? []) this.logMessage(message);
			}
			this.releaseMainWaits();
			// Retries and queued continuations stay in the turn, but not in a lost one: each of them would be refused.
			if (willContinue && !turn?.lost) return;
			this.spend.flush();
			this.turn = undefined;
			// A prompt cancelled before its first request stays in the log, unanswered.
			this.logNew([]);
		} catch (error) {
			this.fail(`OptChat stopped logging: ${errorText(error)}. Every prompt will be refused until restart.`);
		}
	}

	/**
	 * Host compaction (threshold, overflow, rollover, /compact). The model reads the OptChat view, not the host history,
	 * so the raw messages the host keeps only grow its local estimate and re-trigger maintenance. Answer with a fixed
	 * marker summary, no model call: the host drops the raw messages, which the memory log already holds. The open turn
	 * is cut only when it is most of what the host would drop: a cut that would drop its first message moves to that
	 * message while the older history is at least as large as the turn's dropped part. Otherwise, or when the cut
	 * cannot move there, the host's cut stands and the summary names the turn's first message and its cut steps, which the
	 * log holds.
	 */
	async beforeCompact(event: SessionBeforeCompactEvent): Promise<SessionBeforeCompactResult | undefined> {
		if (this.passive) return undefined;
		// Messages completed before this compaction are durable and their bookkeeping applied.
		await this.logChain;
		const answer = this.answerCompaction(event);
		const tokens: unknown = event.preparation.tokensBefore;
		// One row per answered compaction, counts and a closed reason only: the sink never sees message text.
		this.record({
			type: "host-compaction",
			at: new Date().toISOString(),
			outcome: answer.outcome,
			reason: answer.reason,
			tokensBefore: typeof tokens === "number" && Number.isFinite(tokens) ? tokens : null,
			cut: answer.cut,
		});
		return answer.result;
	}

	/** The answer to one host compaction and what it is called in the metric sink. */
	private answerCompaction(event: SessionBeforeCompactEvent): CompactionAnswer {
		const { preparation } = event;
		const turn = this.turn;
		const anchor = turn?.first ?? turn?.after;
		const firstId = turn?.firstId;
		let at = -1;
		let olderBytes: number | null = null;
		let openTurnBytes: number | null = null;
		const cut = (decision: HostCutDecision): HostCutDiagnostic => ({
			decision,
			messagesToSummarize: preparation.messagesToSummarize.length,
			turnPrefixMessages: preparation.turnPrefixMessages.length,
			anchor: turn?.first ? "first" : turn?.after ? "after" : null,
			droppedAnchorIndex: at < 0 ? null : at,
			hasRecoveryPointer: firstId !== undefined,
			olderBytes,
			openTurnBytes,
		});
		const cancel = (reason: HostCompactionCancelReason, decision: HostCutDecision): CompactionAnswer =>
			({ result: { cancel: true }, outcome: "cancelled", reason, cut: cut(decision) });
		if (this.state.kind !== "ready") return cancel("not-ready", "not-ready");
		const marker = (firstKeptEntryId: string, decision: HostCutDecision): CompactionAnswer => ({
			result: { compaction: { summary: HOST_COMPACTION_SUMMARY, firstKeptEntryId, tokensBefore: preparation.tokensBefore } },
			// The cut moved when it no longer sits where the host put it.
			outcome: firstKeptEntryId === preparation.firstKeptEntryId ? "marker" : "cut-moved",
			reason: null,
			cut: cut(decision),
		});
		const dropped = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
		at = anchor ? this.find(dropped, anchor) : -1;
		const kept = event.branchEntries.findIndex((entry) => entry.id === preparation.firstKeptEntryId);
		// The turn's cut messages, those of its earlier cuts included: the branch still holds them, `dropped` does not.
		const cutSpan = (): CutSpan | undefined =>
			turn && this.spanAmong(kept < 0 ? dropped : event.branchEntries.slice(0, kept).map(branchEntryMessage), turn);
		// The host's cut inside the open turn, with a pointer to the turn's first message and its cut messages in the log.
		const inTurn = (decision: HostCutDecision): CompactionAnswer | undefined =>
			firstId === undefined
				? undefined
				: {
						result: {
							compaction: {
								summary: hostCompactionSummaryInTurn(firstId, cutSpan()),
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						},
						outcome: "cut-in-turn",
						reason: null,
						cut: cut(decision),
					};
		// An earlier cut already dropped the turn's anchor: this cut is inside the turn too, and points at the same message.
		if (!anchor || at < 0) {
			const prior = turn?.cut ? inTurn("prior-in-turn-cut") : undefined;
			if (prior) return prior;
			// The host hands over only what follows its last compaction. An anchor that is neither there nor in what it
			// keeps can go away: a rollover shows the latest user request again after the cut, until a newer one takes its
			// place. While the host still lists such an anchor, the turn goes on from it and not from the summary.
			const stays = !anchor || kept < 0 || event.branchEntries.slice(kept).some((entry) => {
				const message = branchEntryMessage(entry);
				return message !== undefined && !isStoppedReply(message) && stamp(message) === anchor.stamp && keyOf(message) === anchor.key;
			});
			return (stays ? undefined : inTurn("anchor-not-kept")) ??
				marker(preparation.firstKeptEntryId, anchor ? "anchor-not-dropped" : "no-anchor");
		}
		if (dropped[at]!.role === "compactionSummary") return cancel("leftover-summary", "leftover-summary");
		// Moving the cut back frees only the older history: too little when the open turn is most of the drop.
		if (at === 0) return inTurn("no-older-history") ?? cancel("nothing-older", "no-older-history");
		const size = (messages: readonly AgentMessage[]): number => messages.reduce((sum, m) => sum + utf8Length(JSON.stringify(m)), 0);
		olderBytes = size(dropped.slice(0, at));
		openTurnBytes = size(dropped.slice(at));
		if (olderBytes < openTurnBytes) {
			const answer = inTurn("open-turn-larger");
			if (answer) return answer;
		}
		for (let index = event.branchEntries.length - 1; index >= 0; index--) {
			const entry = event.branchEntries[index]!;
			const message = branchEntryMessage(entry);
			if (!message || stamp(message) !== anchor.stamp || keyOf(message) !== anchor.key) continue;
			if (isCutPoint(entry) && !isStoppedReply(message)) return marker(entry.id, "anchor-cut-point");
			return inTurn("anchor-not-cut-point") ?? cancel("anchor-not-cut-point", "anchor-not-cut-point");
		}
		return inTurn("anchor-not-in-branch") ?? cancel("anchor-not-in-branch", "anchor-not-in-branch");
	}

	toolResult(event: ToolResultEvent): ToolResultEventResult | undefined {
		if (this.state.kind !== "ready" || this.unclippedTools.has(event.toolName)) return undefined;
		const cap = this.config!.toolCap;
		const text = event.content
			.filter((part): part is TextContent => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		if (text.length <= cap) return undefined;
		// Capture before the cap: the durable log keeps this full text.
		this.captured.set(event.toolCallId, text);
		const images = event.content.filter((part): part is ImageContent => part.type === "image");
		return { content: [{ type: "text", text: capText(text, cap) }, ...images] };
	}

	/** Prior host history is not this chat's turn; reset turn tracking for the new session. */
	sessionChanged(ctx: ExtensionContext): void {
		this.leaseRetryAttempt?.abort();
		this.passiveRunOpen = false;
		this.lastRequestRefusal = undefined;
		this.awaitingRecovery = undefined;
		this.pressure.reset();
		this.saveUnanswered();
		this.projectEvidence?.reset();
		this.lastEvidence = undefined;
		this.turn = undefined;
		this.cutoff = Date.now();
		// An earlier session's queued entry may still be hydrating from host storage. The new session
		// must not wait for it: its own entries start a fresh chain, ordered in the store's write queue.
		this.priorLogChains.push(this.logChain);
		this.logChain = Promise.resolve();
		this.captured = new Map();
		this.capturedCalls = new Map();
		this.resetCacheFence();
		// The child view belongs to the session it was published from: revoke it, then publish the new session's.
		this.unpublish?.();
		this.unpublish = undefined;
		if (this.childViewEnabled && this.state.kind === "ready") this.publishChildView(ctx);
	}

	/**
	 * Ends this chat's memory, as session_shutdown does and as `/optchat new` does: appends and triage settle,
	 * compressor jobs stop, and the store closes with its lease released. Nothing reaches it afterwards. With `archiveAt`
	 * the store is archived instead of just closed (`Store.archive` renames while still holding its lease) and the
	 * archive path is returned.
	 */
	async shutdown(archiveAt?: Date): Promise<string | undefined> {
		this.awaitingRecovery = undefined;
		if (this.state.kind === "inactive") this.state.retry = undefined;
		this.leaseRetryAttempt?.abort();
		this.externalReadsOpen = false;
		this.saveUnanswered();
		if (archiveAt === undefined) this.projectEvidence?.close();
		else this.projectEvidence?.reset();
		this.turn = undefined;
		// Queued appends settle while the store is still open.
		await Promise.all([...this.priorLogChains, this.logChain]);
		this.priorLogChains = [];
		// Triage still judging gets a short wait, then is abandoned: it must never write once the store closes.
		await this.settleTriage();
		this.spend.flush();
		this.triageAbort.abort();
		this.rules?.close();
		this.rules = undefined;
		this.state = { kind: "closed" };
		this.unpublish?.();
		this.unpublish = undefined;
		this.captured = new Map();
		this.capturedCalls = new Map();
		this.resetCacheFence();
		const memory = this.memory;
		const store = this.store;
		this.memory = undefined;
		this.lastEvidence = undefined;
		this.store = undefined;
		await memory?.close();
		if (archiveAt === undefined) {
			await store?.close();
			return undefined;
		}
		return store?.archive(archiveAt, (message) => this.notify(message, "warning"));
	}

	/**
	 * `/optchat new`: archives this chat's store and opens an empty one at the same path. The archive is a sibling
	 * rename, so its files keep their bytes, and `--optchat-dir <archive>` reopens the old chat.
	 */
	private async startNewChat(ctx: ExtensionCommandContext): Promise<string> {
		let directory = this.newChatDirectory(ctx);
		const now = new Date();
		const planned = nextArchivePath(directory, now);
		if (ctx.hasUI) {
			const proceed = await ctx.ui.confirm(
				"Start a new OptChat chat?",
				`The current chat moves to ${planned}; nothing in it is deleted. A new, empty chat opens at ${directory}.`,
			);
			if (!proceed) return "OptChat new chat cancelled: nothing changed.";
			// The dialog may have been open while the agent started a turn.
			directory = this.newChatDirectory(ctx);
		}
		let archive: string;
		try {
			const archived = await this.shutdown(now);
			if (archived === undefined) throw new Error("the store was not archived");
			archive = archived;
		} catch (error) {
			const failure = await this.reopen(ctx);
			const state = failure === undefined ? `the chat is open again at ${directory}` : `reopening ${directory} failed (${failure})`;
			throw new Error(`could not archive the chat (${errorText(error)}); ${state}`);
		}
		// A fresh chat starts as a new session does: earlier host messages are prior history, and the counters start at zero.
		this.cutoff = Date.now();
		this.counts = new GateCounts();
		this.gateFailure = undefined;
		this.mainRetries = 0;
		this.lastRequestRefusal = undefined;
		this.awaitingRecovery = undefined;
		this.pressure.reset();
		const failure = await this.reopen(ctx);
		if (failure !== undefined) {
			throw new Error(
				`the previous chat is archived at ${archive}, but no fresh chat opened at ${directory} (${failure}); ` +
					`reopen the previous chat with --optchat-dir ${archive}`,
			);
		}
		return `OptChat started a new chat. The previous chat is archived at ${archive}; reopen it with --optchat-dir ${archive}.`;
	}

	/**
	 * `/optchat prune [--days N] [--delete]`: lists stores and archives under the OMP agent directory whose newest write
	 * is older than N days (default 30), and with `--delete` removes each one no live writer holds and this session does
	 * not own. Without `--delete` nothing is removed. A store's log and summaries go with it.
	 */
	private async pruneCommand(argument: string): Promise<string> {
		let age: number | undefined;
		let remove = false;
		const usage = "usage: /optchat prune [--days N] [--delete]";
		const words = argument.split(/\s+/).filter(Boolean);
		for (let index = 0; index < words.length; index++) {
			const word = words[index]!;
			if (word === "--delete" && !remove) {
				remove = true;
				continue;
			}
			if (word === "--days" && age === undefined) {
				const value = words[++index];
				if (value === undefined || !/^\d+$/.test(value)) throw new Error(usage);
				age = Number(value);
				if (!Number.isSafeInteger(age) || age < 1) throw new Error(usage);
				continue;
			}
			throw new Error(usage);
		}
		const days = age ?? 30;
		const agentDirectory = this.pi.pi.getAgentDir();
		const keep = this.store?.directory ?? this.config?.directory ?? "";
		const results = await pruneStores(agentDirectory, { days, remove, keep });
		if (results.length === 0) return `OptChat prune: no verified candidates older than ${days} days under ${agentDirectory}. Unrecognized or inaccessible stores are skipped.`;
		const total = results.reduce((sum, entry) => sum + entry.bytes, 0);
		const removed = results.filter((entry) => entry.kept === undefined);
		const freed = removed.reduce((sum, entry) => sum + entry.bytes, 0);
		const lines = results.map((entry) => {
			const action = entry.kept === "current" ? "current session: kept" : entry.kept === "live" ? "open by another writer: kept" : entry.kept === "listed" ? "listed only" : "removed";
			return `${storeBytesLabel(entry.bytes)}  ${entry.path}  (${action})`;
		});
		const head = remove
			? `OptChat prune: ${removed.length} of ${results.length} items older than ${days} days removed, ${storeBytesLabel(freed)} in removed files; ${storeBytesLabel(total - freed)} kept.`
			: `OptChat prune: ${results.length} items older than ${days} days, ${storeBytesLabel(total)} total. Nothing was removed; add --delete.`;
		return [head, ...lines].join("\n");
	}

	/** The directory a new chat replaces. Needs this session's memory open and the agent idle, as `import` does. */
	private newChatDirectory(ctx: ExtensionContext): string {
		const store = this.store;
		const reason = this.closedReason();
		if (reason !== undefined || store === undefined) throw new Error(`this session holds no open memory (${reason ?? "memory is closed"})`);
		if (!ctx.isIdle()) throw new Error("wait until the agent is idle before starting a new chat");
		return store.directory;
	}

	/**
	 * Opens the store at its configured path again with a new triage signal: the one piece the closed memory left aborted.
	 * Returns undefined once memory is open, otherwise the reason.
	 */
	private async reopen(ctx: ExtensionContext): Promise<string | undefined> {
		this.triageAbort = new AbortController();
		this.state = { kind: "starting" };
		try {
			await this.open(ctx);
		} catch (error) {
			if (this.state.kind === "starting") this.state = { kind: "failed", reason: errorText(error) };
		}
		return this.closedReason();
	}

	/** Why this session has no open memory, or undefined when it has one: a failure, a lease conflict, or the state's name. */
	private closedReason(): string | undefined {
		const state = this.state;
		switch (state.kind) {
			case "ready":
				return this.memory === undefined ? "memory is missing" : undefined;
			case "failed":
			case "inactive":
				return state.reason;
			case "starting":
				return "memory is still opening";
			case "closed":
				return "memory is closed";
		}
	}

	/** Log a waiting prompt and messages held for a snapshot that will not come. */
	private saveUnanswered(): void {
		if (this.state.kind !== "ready") return;
		try {
			if (this.pending) this.supersede(this.pending);
			this.logNew([]);
		} catch (error) {
			this.fail(`OptChat could not save the pending messages: ${errorText(error)}. Every prompt will be refused until restart.`);
		}
	}

	// --- /optchat --------------------------------------------------------------------

	async command(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const trimmed = args.trim();
		const space = trimmed.search(/\s/);
		const action = space < 0 ? trimmed : trimmed.slice(0, space);
		const argument = space < 0 ? "" : trimmed.slice(space).trim();
		try {
			switch (action) {
				case "":
				case "status":
					ctx.ui.notify(this.statusText(ctx), "info");
					return;
				case "explain":
				case "index":
					ctx.ui.notify(this.explainEvidence(), "info");
					return;
				case "view":
					ctx.ui.notify(this.openMemory().render(), "info");
					return;
				case "export":
					ctx.ui.notify(this.exportTo(argument, ctx.cwd), "info");
					return;
				case "import":
					if (!ctx.isIdle()) throw new Error("wait until the agent is idle before importing");
					ctx.ui.notify(await this.importFrom(argument, ctx.cwd), "info");
					return;
				case "rules":
					ctx.ui.notify(this.rulesCommand(argument), "info");
					return;
				case "new":
					ctx.ui.notify(await this.startNewChat(ctx), "info");
					return;
				case "prune":
					ctx.ui.notify(await this.pruneCommand(argument), "info");
					return;
				default:
					throw new Error(`unknown subcommand "${action}" (use status, view, explain, index, export PATH, import PATH, rules [remove ID], new or prune [--days N] [--delete])`);
			}
		} catch (error) {
			ctx.ui.notify(`/optchat ${action}: ${errorText(error)}`, "error");
		}
	}

	/**
	 * Compressor calls and their reported cost for this store, from its metric sink; undefined while none were recorded, so an
	 * idle status stays unchanged. A call without a reported cost is unknown, never $0.
	 */
	private compressorSpendLine(): string | undefined {
		const store = this.store;
		if (store === undefined) return undefined;
		try {
			const { calls, reportedUsd, unknownCost } = readCompressorSpend(this.metricsFile(store));
			if (calls === 0) return undefined;
			const known = calls - unknownCost;
			if (unknownCost === 0) return `compressor spend (this store): ${calls} calls, $${reportedUsd.toFixed(4)} reported`;
			if (known === 0) return `compressor spend (this store): ${calls} calls, cost unknown (the host reported none)`;
			return `compressor spend (this store): ${calls} calls, $${reportedUsd.toFixed(4)} reported for ${known}; cost unknown for ${unknownCost}`;
		} catch (error) {
			return `compressor spend (this store): unavailable (${errorText(error)})`;
		}
	}

	/**
	 * Judge calls and their reported cost for this store, per gate, from its metric sink; undefined while none were
	 * recorded. A judgment that reported no cost is unknown, never $0.
	 */
	private judgmentSpendLine(): string | undefined {
		const store = this.store;
		if (store === undefined) return undefined;
		// Pending in-memory spend is flushed here so status reports what this session spent, not only earlier rows.
		this.spend.flush();
		try {
			const spend = readJudgmentSpend(this.metricsFile(store));
			if (spend.size === 0) return undefined;
			const parts = [...spend.entries()].map(([gate, entry]) => {
				const known = entry.calls - entry.unknownCost;
				const failures = entry.failures === 0 ? "" : `, ${entry.failures} failed`;
				if (entry.unknownCost === 0) return `${gate} ${entry.calls} calls $${entry.reportedUsd.toFixed(4)}${failures}`;
				if (known === 0) return `${gate} ${entry.calls} calls cost unknown${failures}`;
				return `${gate} ${entry.calls} calls $${entry.reportedUsd.toFixed(4)} for ${known}, ${entry.unknownCost} unknown${failures}`;
			});
			return `judge spend (this store): ${parts.join("; ")}`;
		} catch (error) {
			return `judge spend (this store): unavailable (${errorText(error)})`;
		}
	}

	private statusText(ctx: ExtensionCommandContext): string {
		const state = this.state;
		const lines = [
			`OptChat: ${state.kind === "failed" || state.kind === "inactive" ? `${state.kind}: ${state.reason}` : state.kind}`,
			...diagnosticStatusLines(ctx, this.lastMainCacheMode, this.lastCompressorCacheMode),
		];
		const pressure = this.pressure.status();
		if (pressure) lines.push(pressure);
		if (this.lastRequestRefusal) lines.push(`last OptChat request refusal: ${this.lastRequestRefusal}`);
		if (this.config) {
			lines.push(`directory: ${this.store?.directory ?? this.config.directory}`);
			lines.push(`compressor: ${this.compressor ? `${this.compressor.provider}/${this.compressor.id}` : this.config.model}`);
		}
		if (this.memory) {
			const status = this.memory.status();
			lines.push(
				`messages: ${status.messages}; tree nodes: ${status.nodes}; compressor jobs running: ${status.pending}`,
				`view: ${status.parts} lines, ${status.viewBytes} of ${this.config!.viewBytes} bytes`,
				`compressor fallbacks: ${this.mainRetries} main-model retries; ${status.extractive} unsummarized stand-ins`,
			);
			if (status.rescueCalls > 0) lines.push(`main-model calls during compressor outages: ${status.rescueCalls}`);
			const queue = this.memory.readiness();
			const oldest = queue.oldestMissing === undefined ? "" : ` (oldest message ${queue.oldestMissing})`;
			lines.push(`summaries: ${queue.state}; missing leaves: ${queue.missingLeaves}${oldest}; queued merges: ${queue.queuedMerges}; job limit: ${queue.capacity}/${this.config!.jobs}`);
			if (status.backoffMs > 0) lines.push(`compressor: paused (next attempt in about ${Math.ceil(status.backoffMs / 1_000)} s or later)`);
			// Shown once the compressor has run, so an idle status stays unchanged.
			if (status.compressorCalls > 0) {
				lines.push(
					`compressor calls: ${status.compressorCalls}; ${status.headRetries} head retries, ${status.lengthRetries} length retries`,
				);
			}
		}
		const spend = this.compressorSpendLine();
		if (spend) lines.push(spend);
		const judgeSpend = this.judgmentSpendLine();
		if (judgeSpend) lines.push(judgeSpend);
		lines.push(...this.gateStatus());
		lines.push(
			`stateless OpenAI: ${process.env.PI_OPENAI_STATEFUL === "0" ? "requested (PI_OPENAI_STATEFUL=0)" : "not set; official OpenAI main requests may chain responses"}`,
			`settlement deadline: ${this.settleTimeoutMs} ms (host handler limit ${HOST_HANDLER_LIMIT_MS} ms)`,
			"host maintenance: OptChat answers host compaction with a marker summary, never a model call; it may cut the open turn with a recovery pointer; automatic shake pruning bypasses that hook",
			"correlation: main provider responses carry no request identity; cache writers are compressor-only",
			`child view: ${this.childStatus}`,
			"side turns (/btw, recaps): the host gives no typed purpose; see issue #1",
		);
		return lines.join("\n");
	}

	// --- System One (opt-in gates) --------------------------------------------------

	/** The judge factory's answer for one gate. A factory that throws is recorded as a failure and counts as no judge. */
	private factoryJudge(ctx: ExtensionContext, gate: GateKey): Judge | undefined {
		try {
			return this.judges(ctx, GATE_PURPOSE[gate]);
		} catch (error) {
			this.gateFail(gate, error);
			return undefined;
		}
	}

	/**
	 * How one gate may judge. The session-model fallback runs no gate: each is inactive on it, which is not a failure
	 * and records nothing. Each judgment of a returned judge is counted for `/optchat status`.
	 */
	private judgingFor(ctx: ExtensionContext, gate: GateKey): Judging {
		const judge = this.factoryJudge(ctx, gate);
		if (!judge) return { kind: "none" };
		if (sessionFallbackOf(judge)) return { kind: "inactive" };
		return {
			kind: "judge",
			judge: counted(judge, {
				call: () => this.counts.add(gate, "calls"),
				done: (usage, ms) => this.spend.done(gate, usage, ms),
				failed: () => this.spend.failed(gate),
			}),
		};
	}

	/** Records the latest System One failure for `/optchat status`, bounded and without model output. */
	private gateFail(gate: GateKey, reason: unknown): void {
		this.gateFailure = `${GATE_LABEL[gate]}: ${boundedGateError(reason)}`;
		this.counts.add(gate, "failures");
	}

	/** The prefetch messages of one turn, frozen at its start; rules retain a separate typed snapshot. */
	private async extraFor(
		tail: AgentMessage[],
		memory: Memory,
		ctx: ExtensionContext,
		deadline: number,
		timestamp: number,
	): Promise<UserMessage[]> {
		const extra: UserMessage[] = [];
		const block = await this.prefetch(tail, memory, ctx, deadline);
		if (block !== undefined) extra.push({ role: "user", content: [{ type: "text", text: block }], timestamp });
		return extra;
	}

	/** The prefetch block for the newest user message of the turn; undefined when it does not apply or fails open. */
	private async prefetch(tail: AgentMessage[], memory: Memory, ctx: ExtensionContext, deadline: number): Promise<string | undefined> {
		const config = this.config;
		if (!config?.gates.prefetch) return undefined;
		const newest = tail.findLast((message) => message.role === "user");
		const message = newest?.role === "user"
			? typeof newest.content === "string"
				? newest.content
				: newest.content.filter((part): part is TextContent => part.type === "text").map((part) => part.text).join("\n")
			: undefined;
		// No judge is resolved unless there is a merged line to judge and time left within the settle deadline.
		const remaining = Math.min(PREFETCH_MS, deadline - Date.now() - PREFETCH_MARGIN_MS);
		if (message === undefined || message.length === 0 || remaining <= 0 || !memory.viewLines().some((line) => line.n >= 2)) {
			return undefined;
		}
		const judging = this.judgingFor(ctx, "prefetch");
		if (judging.kind === "inactive") return undefined;
		if (judging.kind === "none") {
			this.gateFail("prefetch", "no judge candidate");
			return undefined;
		}
		let block: string | undefined;
		try {
			block = await prefetchBlock(memory, {
				judge: judging.judge,
				message,
				k: config.gates.prefetchK,
				min: config.gates.prefetchMin,
				timeoutMs: remaining,
			});
		} catch (error) {
			this.gateFail("prefetch", error);
			return undefined;
		}
		if (block !== undefined) {
			this.counts.add("prefetch", "blocks");
			this.counts.add("prefetch", "bytes", utf8Length(block));
		}
		return block;
	}

	/** Queues one durable user message for triage. The chain runs in log order and never rejects. */
	private queueTriage(source: number, text: string, ctx: ExtensionContext): void {
		// Bound to the memory that queued it: once that memory closes its signal is aborted, so the job writes nothing.
		const abort = this.triageAbort.signal;
		this.triageChain = this.triageChain
			.then(() => this.triage(source, text, ctx, abort))
			.catch((error: unknown) => this.gateFail("rules", error));
	}

	/**
	 * One admitted human message: judge, then apply its changes in source order, each sentence's add, replace or remove
	 * on its own, with its own rule id. A failed judgment changes no rule; a failed change does not stop the next one.
	 */
	private async triage(source: number, text: string, ctx: ExtensionContext, abort: AbortSignal): Promise<void> {
		const ledger = this.rules;
		const config = this.config;
		if (!ledger || !config || abort.aborted) return;
		const judging = this.judgingFor(ctx, "rules");
		if (judging.kind === "inactive") return;
		if (judging.kind === "none") {
			this.gateFail("rules", "no judge candidate");
			return;
		}
		const sentences = ruleSentences(text);
		const offered = triageTargets(ledger.active(), text, sentences);
		let result: JudgmentResult<Questions>;
		try {
			result = await judgeWithin(
				judging.judge,
				{ state: triageState(text, sentences), questions: triageQuestions(offered, sentences) },
				TRIAGE_MS,
				abort,
			);
		} catch (error) {
			if (!abort.aborted) this.gateFail("rules", error);
			return;
		}
		// Shutdown began while the judge answered: the ledger is closing, so nothing is written.
		if (abort.aborted) return;
		// queueTriage is reached only from a durably admitted human user message.
		const changes = decideTriage("human", result.answers, offered, config.gates.ruleAdd, text, sentences);
		let added = false;
		for (const change of changes) {
			if (change.kind === "remove") {
				try {
					// remove checks current activity, not the snapshot offered before the judge wait.
					if (ledger.remove(change.removes, Date.now())) {
						this.counts.add("rules", "removed");
						this.notify(`OptChat rule ${change.removes} withdrawn by message ${source}.`, "info");
					}
				} catch (error) {
					this.gateFail("rules", error);
				}
				continue;
			}
			let rule: Rule;
			try {
				rule = change.kind === "add"
					? ledger.add(source, change.text, Date.now())
					: ledger.replace(change.replaces, source, change.text, Date.now());
			} catch (error) {
				this.gateFail("rules", error);
				continue;
			}
			added = true;
			this.counts.add("rules", change.kind === "add" ? "added" : "replaced");
			const outcome = change.kind === "add" ? "added" : `replaced ${change.replaces}`;
			this.notify(`OptChat rule ${rule.id} ${outcome} from message ${source}: ${rule.text}\nUndo with /optchat rules remove ${rule.id}.`, "info");
		}
		// One row per triage: the judge's probabilities, the cutoff and whether any rule was written; never the message or a rule's text.
		const { pRule, pSentenceMax } = triageProbabilities(result.answers, sentences);
		this.record({ type: "rules", at: new Date().toISOString(), pRule, pSentenceMax, sentences: sentences.length, cutoff: config.gates.ruleAdd, added });
	}

	/** Waits for queued triage at most SHUTDOWN_TRIAGE_MS. The caller then aborts whatever still runs. */
	private async settleTriage(): Promise<void> {
		const { promise: bound, resolve } = Promise.withResolvers<void>();
		const timer = setTimeout(resolve, SHUTDOWN_TRIAGE_MS);
		try {
			await Promise.race([this.triageChain, bound]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** The compressor's importance hint for one leaf; undefined when the judge is missing or fails. */
	private async valueHintFor(source: { kind: Kind; text: string }, signal: AbortSignal): Promise<string | undefined> {
		const ctx = this.ctx;
		const judging = ctx ? this.judgingFor(ctx, "valueScore") : undefined;
		if (judging?.kind !== "judge") return undefined;
		const hint = await valueHint(judging.judge, source, signal);
		if (hint !== undefined) this.counts.add("valueScore", "hints");
		return hint;
	}

	/** `/optchat status` lines for the System One gates. With every gate off there are none: status matches v0.5.0. */
	private gateStatus(): string[] {
		const gates = this.config?.gates;
		if (!gates || !(gates.rules || gates.prefetch || gates.valueScore || gates.recall)) return [];
		const flag = (on: boolean) => (on ? "on" : "off");
		const lines = [
			`System One gates: rules ${flag(gates.rules)}, prefetch ${flag(gates.prefetch)}, value-score ${flag(gates.valueScore)}, recall ${flag(gates.recall)}`,
		];
		const judge = this.ctx ? this.factoryJudge(this.ctx, "rules") : undefined;
		const model = (judge as NamedJudge | undefined)?.primaryModel?.();
		const fallback = judge !== undefined && sessionFallbackOf(judge);
		lines.push(
			`judge: ${model ? `${model.provider}/${model.id}` : "none (the judge role has no credentialed candidate, or resolving it failed)"}${fallback ? " (session model fallback: the judge role has no native candidate; no gate runs)" : ""}`,
		);
		if (fallback) {
			for (const gate of GATE_KEYS) {
				if (gates[gate]) lines.push(`${GATE_LABEL[gate]} inactive: ${INACTIVE_REASON}`);
			}
		}
		if (gates.rules) lines.push(`standing rules: ${this.rules?.active().length ?? 0} active`);
		lines.push(`last System One failure: ${this.gateFailure ?? "none"}`);
		lines.push(...this.counts.lines(gates));
		return lines;
	}

	/** `/optchat rules` lists standing rules; `/optchat rules remove ID` removes one. */
	private rulesCommand(argument: string): string {
		const ledger = this.rules;
		if (!ledger) throw new Error("standing rules are off or unavailable (they are on unless the session started with --no-optchat-rules)");
		if (argument.length === 0) {
			const active = ledger.active();
			if (active.length === 0) return "OptChat has no standing rules.";
			return ["OptChat standing rules:", ...active.map((rule) => `${rule.id} [${rule.source}] ${rule.text}`)].join("\n");
		}
		const [verb, id, ...extra] = argument.split(/\s+/);
		if (verb !== "remove" || id === undefined || extra.length > 0) {
			throw new Error("usage: /optchat rules | /optchat rules remove ID");
		}
		if (!ledger.remove(id, Date.now())) throw new Error(`no active rule ${id}`);
		return `OptChat rule ${id} removed.`;
	}

	private exportTo(argument: string, cwd: string): string {
		const memory = this.openMemory();
		const path = this.pathArgument(argument, cwd);
		writeExportFile(path, Buffer.from(exportHtml(memory), "utf8"));
		return `OptChat exported ${memory.status().messages} messages to ${path}`;
	}

	private async importFrom(argument: string, cwd: string): Promise<string> {
		const memory = this.openMemory();
		const path = this.pathArgument(argument, cwd);
		const count = await importHistoryAsync(memory, readFileSync(path, "utf8"));
		return `OptChat imported ${count} messages from ${path}`;
	}

	private pathArgument(argument: string, cwd: string): string {
		if (argument.length === 0) throw new Error("a file path is required");
		if (argument.includes("\0")) throw new Error("the path contains a NUL character");
		return resolve(cwd, argument);
	}
}

/** Persistent sessions have an allocated path even before the host writes the first entry. */
function warnInMemoryHost(ctx: ExtensionContext): void {
	try {
		if (typeof ctx.sessionManager.getSessionFile !== "function" || ctx.sessionManager.getSessionFile() !== undefined) return;
		const warning = "OptChat: OMP has no session file, but OptChat can still read and save permanent history. " +
			"For a disposable run use --no-session --optchat-disposable (or --no-optchat).";
		// Print mode can have a no-op UI. Never mix diagnostics into stdout or JSON output.
		if (ctx.hasUI) ctx.ui.notify(warning, "warning");
		else console.warn(warning);
	} catch {
		// Optional diagnostics cannot gate startup.
	}
}

/** OptChat for OMP: active by default for the main agent, unless explicitly opted out. */
export function createOptChat(options: OptChatOptions = {}): (pi: ExtensionAPI) => void {
	const settleTimeoutMs = options.settleTimeoutMs ?? SETTLE_TIMEOUT_MS;
	if (!Number.isFinite(settleTimeoutMs) || settleTimeoutMs <= 0 || settleTimeoutMs >= HOST_HANDLER_LIMIT_MS) {
		throw new Error(`OptChat settleTimeoutMs must be above 0 and below the host's ${HOST_HANDLER_LIMIT_MS} ms handler limit`);
	}
	const maxTokens = options.compressorMaxTokens;
	if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 512)) {
		throw new Error("OptChat compressorMaxTokens must be an integer from 1 to 512");
	}
	const policy: CompressorPolicy = { admit: options.admitCompressorCall, maxTokens };
	const judges: JudgeFactory = options.judge ?? hostJudge;
	return (pi: ExtensionAPI): void => {
		// Flags are parsed after factories run: register unconditionally, read in session_start.
		registerFlags(pi);
		let chat: OptChat | undefined;
		const override = process.env.OPTCHAT_METRICS_FILE;
		// The default sink is the store's own `metrics.jsonl`; the evidence runner points each host at a file outside its store copy.
		const metricsFile = (store: Pick<Store, "sidecarPath">): string => override || store.sidecarPath(METRICS_FILE);
		const observe = (row: MetricRow, file: string | undefined): void => {
			try {
				if (file) appendMetric(file, row);
			} finally {
				// Only compressor calls reach the usage callback; the other row types are sink-only.
				if (row.type === "compressor") options.onCompressorUsage?.(row);
			}
		};

		pi.registerCommand("optchat", {
			description: "OptChat memory: status | view | explain | index | export PATH | import PATH | rules [remove ID] | prune [--days N] [--delete] | new",
			handler: async (args, ctx) => {
				if (!chat) {
					const inactive = "OptChat is not active in this session (main sessions are active unless opted out with --no-optchat).";
					const trimmed = args.trim();
					const status = trimmed === "" || /^status(?:\s|$)/.test(trimmed);
					ctx.ui.notify(status ? [inactive, ...diagnosticStatusLines(ctx)].join("\n") : inactive, "info");
					return;
				}
				await chat.command(args, ctx);
			},
		});

		// The host matches command names exactly. A phone keyboard's "/OptChat status" would go to the model as chat.
		pi.on("input", (event) => {
			const name = /^\/optchat(?=\s|$)/i.exec(event.text)?.[0];
			if (name === undefined || name === "/optchat") return undefined;
			return { text: `/optchat${event.text.slice(name.length)}` };
		});

		pi.on("session_start", async (_event, ctx) => {
			if (ctx.agent.kind !== "main") {
				// The opt-out covers a child too: no parent view, tools or pressure sampling. A malformed flag attaches nothing.
				let enabled = false;
				try {
					enabled = readEnabled(pi);
				} catch {
					// The main session reports the malformed flag.
				}
				attachChildView(pi, ctx, SYSTEM_BLOCK, enabled);
				return;
			}
			if (chat) return;
			try {
				if (!readEnabled(pi)) return;
			} catch {
				// Invalid activation must enter the same fail-closed startup as any other
				// malformed config: open() reports it and installed context hooks refuse prompts.
			}
			warnInMemoryHost(ctx);
			const active = new OptChat(pi, settleTimeoutMs, observe, metricsFile, policy, judges, options.extractor ?? hostExtractor);
			chat = active;
			// Registered for every opted-in main session. An inactive one (startup lease conflict) passes through.
			pi.on("before_agent_start", (event, handlerCtx) => active.preparePrompt(event.systemPrompt, handlerCtx));
			pi.on("agent_start", () => active.agentStart());
			pi.on("context", (event, handlerCtx) => active.context(event.messages, handlerCtx));
			pi.on("before_provider_request", (event, handlerCtx) => (active.passive ? undefined : active.beforeProviderRequest(event.payload, handlerCtx)));
			pi.on("credential_disabled", () => active.resetCacheFence());
			pi.on("tool_result", (event) => active.toolResult(event));
			pi.on("message_end", (event) => active.messageEnd(event.message));
			pi.on("agent_end", (event) => active.agentEnd(event.messages, event.willContinue === true));
			// Host compaction gets a marker, no model call; an open-turn cut carries a recovery pointer: see beforeCompact.
			pi.on("session_before_compact", (event) => active.beforeCompact(event));
			pi.on("session_switch", (_event, switchCtx) => active.sessionChanged(switchCtx));
			pi.on("session_branch", (_event, branchCtx) => active.sessionChanged(branchCtx));
			pi.on("session_tree", (_event, treeCtx) => active.sessionChanged(treeCtx));
			pi.on("session_shutdown", async () => {
				await active.shutdown();
			});
			await active.start(ctx);
		});
	};
}

export default createOptChat();
