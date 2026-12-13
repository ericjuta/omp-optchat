/** Offline only. No host, store, credential or provider initialization. See plans/cache-economics.md. */
import { createReadStream } from "node:fs";
import { opendir, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isCompressorRow, JUDGMENT_GATES, METRICS_FILE, type JudgmentGate } from "../src/metrics.ts";

export interface EconomicsOptions {
	readonly sessions: readonly string[];
	readonly metrics: readonly string[];
	readonly since: string;
	readonly until: string;
}

type Row = Record<string, unknown>;
const routes = ["codex-lb", "other", "unknown"] as const;
type Route = (typeof routes)[number];
const purposes = new Map<string, JudgmentGate>([
	["optchat-rules", "rules"], ["optchat-prefetch", "prefetch"], ["optchat-value", "value-score"], ["optchat-recall", "recall"],
]);

function object(value: unknown): value is Row {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function utc(value: unknown): number {
	if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return NaN;
	const ms = Date.parse(value);
	const canonical = value.includes(".") ? value : `${value.slice(0, -1)}.000Z`;
	return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? ms : NaN;
}

function amount(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function count(value: unknown): number | null {
	return Number.isSafeInteger(value) ? amount(value) : null;
}

function ratio(n: number, d: number) {
	return d > 0 ? n / d : null;
}

function route(provider: unknown): Route {
	if (typeof provider !== "string" || !provider.trim() || provider === "unknown") return "unknown";
	return provider === "codex-lb" ? "codex-lb" : "other";
}

// Never group by a free-form input string, even a provider, purpose, stop reason or model.
function compressorRoute(model: unknown): Route {
	if (typeof model !== "string") return "unknown";
	const slash = model.indexOf("/");
	return slash > 0 && model.slice(slash + 1).trim() ? route(model.slice(0, slash)) : "unknown";
}

function spend() {
	return { calls: 0, input: 0, output: 0, incompleteTokens: 0, reportedUsd: 0, unknownCost: 0 };
}

function usage() {
	return {
		...spend(), zeroReportedCost: 0, errorsOrAborts: 0, cacheRead: 0, cacheWrite: 0,
		completePrompts: 0, promptTokens: 0, readsOnCompletePrompts: 0, zeroReadPrompts: 0,
		durationMs: 0, durationCalls: 0, ttftMs: 0, ttftCalls: 0,
	};
}

type Usage = ReturnType<typeof usage>;

function observe(group: Usage, record: Row, compressor = false) {
	const tokens = compressor ? record : object(record.usage) ? record.usage : {};
	const cost = amount(compressor ? record.costUsd : object(tokens.cost) ? tokens.cost.total : null);
	group.calls++;
	if (cost === null) group.unknownCost++;
	else {
		group.reportedUsd += cost;
		if (cost === 0) group.zeroReportedCost++;
	}
	if (record.stopReason === "error" || record.stopReason === "aborted") group.errorsOrAborts++;
	const input = count(tokens.input), output = count(tokens.output);
	const read = count(tokens.cacheRead), write = count(tokens.cacheWrite);
	group.input += input ?? 0;
	group.output += output ?? 0;
	group.cacheRead += read ?? 0;
	group.cacheWrite += write ?? 0;
	if (input === null || output === null || read === null || write === null) group.incompleteTokens++;
	if (input !== null && read !== null && write !== null && input + read + write > 0) {
		group.completePrompts++;
		group.promptTokens += input + read + write;
		group.readsOnCompletePrompts += read;
		if (!read) group.zeroReadPrompts++;
	}
	const duration = amount(compressor ? record.latencyMs : record.duration);
	if (duration !== null) {
		group.durationCalls++;
		group.durationMs += duration;
	}
	const ttft = compressor ? null : amount(record.ttft);
	if (ttft !== null) {
		group.ttftCalls++;
		group.ttftMs += ttft;
	}
}

function summary(group: Usage) {
	return {
		...group,
		cacheReadShare: ratio(group.readsOnCompletePrompts, group.promptTokens),
		meanPromptTokens: ratio(group.promptTokens, group.completePrompts),
		meanReportedUsd: ratio(group.reportedUsd, group.calls - group.unknownCost),
		meanDurationMs: ratio(group.durationMs, group.durationCalls),
		meanTtftMs: ratio(group.ttftMs, group.ttftCalls),
	};
}

// A custom delivery can interrupt a tool loop. Do not equate it with a prompt after idle.
function recentStarts() {
	return (["user", "custom"] as const).flatMap(boundary =>
		(["stop", "toolUse", "other"] as const).map(previousStop => ({
			boundary, previousStop, usage: usage(), warmToZero: 0,
		})));
}

function byRoute() {
	return { "codex-lb": usage(), other: usage(), unknown: usage() };
}

type Groups = ReturnType<typeof byRoute>;
function split(groups: Groups) {
	return routes.map(provider => ({ provider, ...summary(groups[provider]) }));
}

function skips() {
	return { malformed: 0, noTimestamp: 0, outsideWindow: 0, otherType: 0, incompatible: 0 };
}

async function inputs(options: EconomicsOptions) {
	const sessions = new Set<string>(), metrics = new Set<string>();
	async function add(path: string, files: Set<string>) {
		if (!(await stat(path)).isFile()) throw new Error("Expected regular input file");
		files.add(await realpath(path));
	}
	async function walk(path: string) {
		for await (const entry of await opendir(path)) {
			const child = join(path, entry.name);
			if (entry.isDirectory()) await walk(child);
			else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "changes.jsonl") await add(child, sessions);
		}
	}
	for (const path of options.sessions) {
		if ((await stat(path)).isDirectory()) await walk(path);
		else await add(path, sessions);
	}
	for (const path of options.metrics) await add((await stat(path)).isDirectory() ? join(path, METRICS_FILE) : path, metrics);
	if (!sessions.size && !metrics.size) throw new Error("No inputs");
	return { sessions: [...sessions].sort(), metrics: [...metrics].sort() };
}

async function scan(path: string, skipped: ReturnType<typeof skips>, visit: (row: Row) => void) {
	function parse(line: string) {
		if (!line.trim()) return;
		let row: unknown;
		try { row = JSON.parse(line); } catch { skipped.malformed++; return; }
		if (object(row)) visit(row);
		else skipped.malformed++;
	}
	// Bun readline also splits U+2028/U+2029 inside valid JSON strings. Only LF frames JSONL.
	let tail = "";
	for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
		const lines = (chunk as string).split("\n");
		lines[0] = tail + lines[0];
		tail = lines.pop()!;
		for (const line of lines) parse(line);
	}
	parse(tail);
}

function judgments() {
	return { ...spend(), failures: 0, ms: 0, missingTimeRows: 0 };
}

// Failed judgments are already included in calls and unknownCost. Reject contradictory counts.
function batch(row: Row) {
	const calls = count(row.calls), failures = count(row.failures), unknown = count(row.unknownCost);
	if (calls === null || failures === null || failures > calls || (unknown !== null && (unknown < failures || unknown > calls))) return null;
	const usd = amount(row.reportedUsd);
	const input = count(row.input), output = count(row.output), ms = amount(row.ms);
	return {
		calls, failures, input: input ?? 0, output: output ?? 0,
		incompleteTokens: input === null || output === null ? calls : failures,
		reportedUsd: usd ?? 0, unknownCost: usd === null || unknown === null ? calls : unknown,
		ms: ms ?? 0, missingTimeRows: Number(ms === null),
	};
}

export async function economics(options: EconomicsOptions) {
	const start = utc(options.since), end = utc(options.until);
	if (!(start < end)) throw new Error("Expected increasing UTC bounds");
	const files = await inputs(options);
	const skipped = { session: skips(), metrics: skips() };
	function inWindow(time: number, counters: ReturnType<typeof skips>) {
		if (!Number.isFinite(time)) counters.noTimestamp++;
		else if (time < start || time >= end) counters.outsideWindow++;
		else return true;
		return false;
	}

	const main = usage(), mainRoutes = byRoute(), first = byRoute(), continuation = byRoute(), unanchored = byRoute();
	const children = byRoute(), topLevel = byRoute();
	const aux = byRoute(), journal = usage(), journalRoutes = byRoute();
	const gates = JUDGMENT_GATES.map(gate => ({ gate, metrics: judgments(), session: usage() }));
	const starts = { user: 0, custom: 0 };
	const recent = recentStarts();
	const seen = new Set<string>();
	const forks = { duplicates: 0, missingId: 0 };
	let childFiles = 0;
	for (const file of files.sessions) {
		const child = await stat(`${dirname(file)}.jsonl`).then(info => info.isFile(), () => false);
		if (child) childFiles++;
		let phase = unanchored;
		let startKind: "user" | "custom" | null = null;
		let last: { time: number; model: string; stop: "stop" | "toolUse" | "other"; warm: boolean } | undefined;
		await scan(file, skipped.session, row => {
			const message = row.type === "message" && object(row.message) ? row.message : undefined;
			const boundary = message?.role === "user" ? "user" :
				row.type === "custom_message" || message?.role === "custom" ? "custom" : null;
			const assistant = message?.role === "assistant";
			if (!boundary && !assistant && row.type !== "model_usage") { skipped.session.otherType++; return; }
			const time = utc(row.timestamp);
			const included = inWindow(time, skipped.session);
			// Rebuild local phase even for inherited entries. Never count an inherited request twice.
			const current = phase;
			const previous = last;
			if (boundary) {
				phase = included ? first : unanchored;
				startKind = boundary;
			} else if (assistant && message) {
				if (phase === first) phase = continuation;
				// Save only metadata. Advance across inherited and out-of-window rows before deduplication.
				last = message.provider === "codex-lb" && typeof message.model === "string" && message.model.trim() ? {
					time, model: message.model,
					stop: message.stopReason === "stop" || message.stopReason === "toolUse" ? message.stopReason : "other",
					warm: object(message.usage) && (count(message.usage.cacheRead) ?? 0) > 0,
				} : undefined;
			}
			if (!included) return;
			if (typeof row.id === "string" && row.id) {
				const key = `${time}:${row.id}`;
				if (seen.has(key)) { forks.duplicates++; return; }
				seen.add(key);
			} else forks.missingId++;
			if (boundary) { starts[boundary]++; return; }
			if (assistant && message) {
				const provider = route(message.provider);
				if (!child && current === first && previous && last && previous.model === last.model &&
					time >= previous.time && time - previous.time <= 300_000) {
					const group = recent.find(g => g.boundary === startKind && g.previousStop === previous.stop)!;
					const before = group.usage.zeroReadPrompts;
					observe(group.usage, message);
					if (previous.warm && group.usage.zeroReadPrompts > before) group.warmToZero++;
				}
				for (const group of [main, mainRoutes[provider], current[provider], (child ? children : topLevel)[provider]]) observe(group, message);
				return;
			}
			const gate = typeof row.purpose === "string" ? purposes.get(row.purpose) : undefined;
			const provider = route(row.provider);
			if (!gate) { observe(aux[provider], row); return; }
			observe(journal, row);
			observe(journalRoutes[provider], row);
			observe(gates.find(entry => entry.gate === gate)!.session, row);
		});
	}

	const compressor = usage(), compressorRoutes = byRoute(), retries = usage();
	const attempts = { first: 0, unknown: 0, waitMs: 0, missingWait: 0 };
	const metricJudgments = judgments();
	const cacheHooks = ["codex-lb", "other"].map(route => ({
		route, clear: 0, released: 0, timeout: 0, unsupported: 0, waitMs: 0, mutated: 0,
	}));
	const host = { compactions: 0, refusals: 0 };
	for (const file of files.metrics) {
		await scan(file, skipped.metrics, row => {
			if (!inWindow(utc(row.at), skipped.metrics)) return;
			if (isCompressorRow(row)) {
				if (row.type === undefined && !("model" in row || "costUsd" in row || "attempt" in row)) { skipped.metrics.incompatible++; return; }
				observe(compressor, row, true);
				observe(compressorRoutes[compressorRoute(row.model)], row, true);
				const attempt = count(row.attempt);
				if (!attempt) attempts.unknown++;
				else if (attempt === 1) attempts.first++;
				else observe(retries, row, true);
				const wait = amount(row.waitMs);
				if (wait === null) attempts.missingWait++;
				else attempts.waitMs += wait;
			} else if (row.type === "judgment") {
				const group = gates.find(entry => entry.gate === row.gate);
				const values = batch(row);
				if (!group || !values) { skipped.metrics.incompatible++; return; }
				for (const key of Object.keys(values) as (keyof typeof values)[]) {
					group.metrics[key] += values[key];
					metricJudgments[key] += values[key];
				}
			} else if (row.type === "cache-hook") {
				const group = cacheHooks.find(entry => entry.route === row.route);
				const wait = row.wait;
				const ms = count(row.waitMs);
				if (!group || ms === null ||
					(wait !== "clear" && wait !== "released" && wait !== "timeout" && wait !== "unsupported") ||
					(row.mode !== "unchanged" && row.mode !== "anthropic-breakpoints" && row.mode !== "responses-breakpoints" && row.mode !== "codex-all-turns")) {
					skipped.metrics.incompatible++;
					return;
				}
				group[wait]++;
				group.waitMs += ms;
				if (row.mode !== "unchanged") group.mutated++;
			} else if (row.type === "host-compaction") host.compactions++;
			else if (row.type === "request-refusal") host.refusals++;
			else skipped.metrics.otherType++;
		});
	}

	// One judgment source for the whole window. The sources overlap but lack a reliable join key.
	const judge = metricJudgments.calls ? metricJudgments : journal;
	const judgmentSource = metricJudgments.calls ? "metrics" : journal.calls ? "session" : "unobserved";
	const reportedUsd = main.reportedUsd + compressor.reportedUsd + judge.reportedUsd;
	const unknownCost = main.unknownCost + compressor.unknownCost + judge.unknownCost;
	const turns = starts.user + starts.custom;
	const perTurn = (group: Usage | ReturnType<typeof judgments>) => ({
		calls: ratio(group.calls, turns), input: ratio(group.input, turns), output: ratio(group.output, turns),
		cacheRead: "cacheRead" in group ? ratio(group.cacheRead, turns) : null,
		cacheWrite: "cacheWrite" in group ? ratio(group.cacheWrite, turns) : null,
		reportedUsd: ratio(group.reportedUsd, turns), unknownCost: ratio(group.unknownCost, turns),
	});
	return {
		window: { since: new Date(start).toISOString(), until: new Date(end).toISOString() },
		inputs: { sessionFiles: files.sessions.length, childFiles, metricFiles: files.metrics.length }, skipped, forks,
		main: { ...summary(main), byProvider: split(mainRoutes), topLevel: split(topLevel), children: split(children) },
		turns: {
			recentCodexLbRootStarts: recent.map(({ usage, ...labels }) => ({ ...labels, ...summary(usage) })),
			starts, first: split(first), continuation: split(continuation), unanchored: split(unanchored),
			windowPerStart: {
				main: perTurn(main), compressor: compressor.calls ? perTurn(compressor) : null,
				judgments: judge.calls ? perTurn(judge) : null,
				input: ratio(main.input + compressor.input + judge.input, turns),
				output: ratio(main.output + compressor.output + judge.output, turns),
				reportedUsd: ratio(reportedUsd, turns), unknownCost: ratio(unknownCost, turns),
			},
		},
		otherAuxiliary: split(aux),
		compressor: { ...summary(compressor), byProvider: split(compressorRoutes), attempts, retries: summary(retries) },
		judgments: {
			metrics: metricJudgments, session: summary(journal), sessionByProvider: split(journalRoutes),
			byGate: gates.map(({ gate, metrics, session }) => ({ gate, metrics, session: summary(session) })),
		},
		cacheHooks, host, totals: { judgmentSource, reportedUsd, unknownCost, billedUsd: null },
		limitations: [
			"Reported USD only; zero reports do not prove free service. Missing costs and token fields are counted, not estimated.",
			"Totals include main requests, compressor attempts and one judgment source. Other auxiliary usage is separate. Unobserved lanes have unknown coverage.",
			"Judgment batches lack provider and cache fields. Journal coverage may differ. Do not add the two sources.",
			"Per-start figures divide window totals by user and custom starts, not matched turns. No savings or billing inference.",
			"Recent codex-lb root starts follow the same model by 0–300 s in one journal; stop reason is not proof of idle state or chaining.",
			"Cache read share uses input + cacheRead + cacheWrite on complete nonempty prompts, not provider hit probability.",
		],
	};
}

const help = "Usage: bun scripts/cache-economics.ts --since UTC --until UTC [--sessions FILE_OR_DIR]... [--metrics FILE_OR_STORE]...";
function parseArgs(args: string[]): EconomicsOptions {
	const sessions: string[] = [], metrics: string[] = [];
	let since = "", until = "";
	for (let i = 0; i < args.length; i += 2) {
		const flag = args[i], value = args[i + 1];
		if (!value || value.startsWith("--")) throw new Error(help);
		if (flag === "--sessions") sessions.push(value);
		else if (flag === "--metrics") metrics.push(value);
		else if (flag === "--since" && !since) since = value;
		else if (flag === "--until" && !until) until = value;
		else throw new Error(help);
	}
	return { sessions, metrics, since, until };
}

if (import.meta.main) {
	try {
		const args = Bun.argv.slice(2);
		if (args.length === 1 && args[0] === "--help") console.log(help);
		else console.log(JSON.stringify(await economics(parseArgs(args)), null, 2));
	} catch {
		console.error(`Census failed. Check UTC bounds and readable inputs. ${help}`);
		process.exitCode = 1;
	}
}
