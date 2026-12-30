#!/usr/bin/env bun
/**
 * Offline replay of recorded compressor replies: which first replies fit a byte limit, how many retries that limit
 * would have cost, and how much of the input's vocabulary the kept line still carries. It reads recorded runs and
 * calls nothing: it imports only node:fs, node:path and node:util. The runs hold real chat text, so the output has
 * counts, sizes and task ids, never input or reply text.
 *
 *   bun evals/compressor/replay-length.ts --run evals/compressor/runs/merge-20261023-jev --limit 512,544 [--json]
 *
 * `--run` takes a run directory or one of its JSONL files and may repeat, as may `--limit` (default 544).
 *
 * A limit is replayed over the recorded attempts: the chain stops at the first reply that fits it with no other
 * defect. That is exact for a limit at or above the one the run used. Below it, a chain can end before any reply
 * fits; those are counted as `unresolved`, because the retry they needed was never made.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";

/** What `Memory` accepts for a 512-byte node: the limit it asks for plus one sixteenth. */
const DEFAULT_LIMIT = 544;
/** `Memory`'s default number of calls per node; a chain this long ended because it ran out, not because a reply was kept. */
const TRIES = 5;

/** Defects other than size, in the order `Memory` names them. Each one also makes it ask again. */
const GUARDS = ["refusal", "marker", "head", "falseUser"] as const;
type Guard = (typeof GUARDS)[number];
type Cause = "length" | Guard;

export interface Attempt {
	readonly attempt: number;
	/** Why this call was made, null on a first attempt. The ab runs do not record it: there it comes from the reply before. */
	readonly retry: string | null;
	readonly bytes: number;
	/** Whether the run itself counted the reply as over its limit. */
	readonly over: boolean;
	readonly guards: readonly Guard[];
	readonly reply: string;
}

export interface Chain {
	readonly task: string;
	/** Null when the run made one completion per task and arm. */
	readonly repetition: number | null;
	readonly arm: string;
	readonly attempts: readonly Attempt[];
	/** The line the run kept, null when it refused, undefined when the files do not say. */
	readonly final: string | null | undefined;
	/** The kept line's defects as recorded; the last reply's when the files do not say. */
	readonly finalGuards: readonly Guard[];
	/** The text the compressor was asked to compress, when the run directory has it. */
	readonly input: string | undefined;
}

export interface Dataset {
	readonly name: string;
	/** "merge": the arms differ in a byte-target sentence on the first request. "ab": they differ in the system prompt. */
	readonly format: "merge" | "ab";
	readonly chains: readonly Chain[];
}

type Flags = Partial<Record<Guard | "over" | "byte" | "falseSpeaker", boolean>>;

interface RawAttempt extends Flags {
	readonly attempt?: number;
	readonly memoryAttempt?: number;
	readonly retry?: string | null;
	readonly bytes: number;
	readonly reply: string;
	readonly hard?: Flags;
}

interface RawResult {
	readonly task: string;
	readonly repetition?: number;
	readonly arm: string;
	readonly attempts: readonly RawAttempt[];
	readonly final?: string | null;
	readonly hard?: Flags;
}

type RawMergeAttempt = RawAttempt & Pick<RawResult, "task" | "repetition" | "arm">;

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

function jsonl<T>(file: string): T[] {
	return readFileSync(file, "utf8").split("\n").flatMap((line, at) => {
		if (!line.trim()) return [];
		try {
			return [JSON.parse(line) as T];
		} catch {
			throw new Error(`${file}:${at + 1}: not JSON`);
		}
	});
}

const guardsOf = (flags: Flags): Guard[] => GUARDS.filter((guard) => flags[guard] || (guard === "falseUser" && flags.falseSpeaker));

function parseAttempts(raw: readonly RawAttempt[], where: string): Attempt[] {
	if (raw.length === 0) throw new Error(`${where}: no attempts`);
	const attempts: Attempt[] = [];
	for (const row of raw) {
		const attempt = row.memoryAttempt ?? row.attempt;
		if (attempt === undefined || typeof row.reply !== "string") throw new Error(`${where}: an attempt has no number or no reply text`);
		if (utf8Bytes(row.reply) !== row.bytes) throw new Error(`${where}: attempt ${attempt} records ${row.bytes} bytes, its reply has ${utf8Bytes(row.reply)}`);
		const previous = attempts.at(-1);
		if (previous && attempt < previous.attempt) throw new Error(`${where}: attempts are out of order`);
		const flags = row.hard ?? row;
		attempts.push({
			attempt,
			retry: row.retry !== undefined ? row.retry : !previous ? null : previous.over ? "length" : (previous.guards[0] ?? "unknown"),
			bytes: row.bytes,
			over: flags.over ?? flags.byte ?? false,
			guards: guardsOf(flags),
			reply: row.reply,
		});
	}
	return attempts;
}

/** Task id to compressor input, from whichever input file the run directory has. */
function loadInputs(dir: string): Map<string, string> {
	const inputs = new Map<string, string>();
	const merge = join(dir, "merge-inputs.json");
	const tasks = join(dir, "tasks.jsonl");
	if (existsSync(merge)) {
		for (const row of JSON.parse(readFileSync(merge, "utf8")) as { id: string; input: string }[]) inputs.set(row.id, row.input);
	} else if (existsSync(tasks)) {
		for (const row of jsonl<{ id: string; instruction: string }>(tasks)) {
			const open = row.instruction.indexOf("<input>\n");
			const close = row.instruction.lastIndexOf("\n</input>");
			if (open < 0 || close < open) throw new Error(`${tasks}: ${row.id} has no <input>`);
			inputs.set(row.id, row.instruction.slice(open + "<input>\n".length, close));
		}
	}
	return inputs;
}

const chainKey = (row: { task: string; repetition?: number; arm: string }): string => JSON.stringify([row.task, row.repetition ?? null, row.arm]);

/** Attempt rows grouped into one result per chain, with the kept lines from the run's results file when it has one. */
function groupMergeAttempts(rows: readonly RawMergeAttempt[], dir: string): RawResult[] {
	const chains = new Map<string, RawMergeAttempt[]>();
	for (const row of rows) {
		const key = chainKey(row);
		const chain = chains.get(key);
		if (chain) chain.push(row);
		else chains.set(key, [row]);
	}
	const file = join(dir, "merge-results.jsonl");
	const results = new Map((existsSync(file) ? jsonl<RawResult>(file) : []).map((row) => [chainKey(row), row]));
	return [...chains].map(([key, attempts]) => {
		const { task, repetition, arm } = attempts[0]!;
		const result = results.get(key);
		return { task, repetition, arm, attempts, final: result?.final, hard: result?.hard };
	});
}

export function loadDataset(path: string): Dataset {
	const isDir = statSync(path).isDirectory();
	const dir = isDir ? path : dirname(path);
	const file = isDir ? ["merge-attempts.jsonl", "results.jsonl"].map((name) => join(dir, name)).find((name) => existsSync(name)) : path;
	if (!file) throw new Error(`${path}: no merge-attempts.jsonl or results.jsonl`);
	const rows = jsonl<RawResult | RawMergeAttempt>(file);
	if (rows.length === 0) throw new Error(`${file}: no rows`);
	const results = rows.every((row): row is RawMergeAttempt => "memoryAttempt" in row)
		? groupMergeAttempts(rows, dir)
		: rows.map((row, at) => {
				if (!("attempts" in row) || !Array.isArray(row.attempts)) throw new Error(`${file}: row ${at + 1} is neither an attempt nor a result`);
				return row;
			});
	const inputs = loadInputs(dir);
	const seen = new Set<string>();
	const chains = results.map((row): Chain => {
		const key = chainKey(row);
		if (seen.has(key)) throw new Error(`${file}: ${key} appears twice`);
		seen.add(key);
		const attempts = parseAttempts(row.attempts, `${file}: ${key}`);
		return {
			task: row.task,
			repetition: row.repetition ?? null,
			arm: row.arm,
			attempts,
			final: row.final,
			finalGuards: row.hard ? guardsOf(row.hard) : attempts.at(-1)!.guards,
			input: inputs.get(row.task),
		};
	});
	const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
	chains.sort((a, b) => order(a.task, b.task) || (a.repetition ?? 0) - (b.repetition ?? 0) || order(a.arm, b.arm));
	return { name: basename(dir), format: results.some((row) => row.attempts.some((attempt) => attempt.memoryAttempt !== undefined)) ? "merge" : "ab", chains };
}

const STOPWORDS = new Set(
	"about after again also although always another because been before being between both cannot could does doing down during each either else even ever every from further have having here however into itself just less like many might more most much must neither only onto other over same shall should since some such than that their them then there these they this those though through thus under until upon very were what when where whether which while will with within without would your e.g i.e".split(" "),
);
/** Joined by code punctuation, camelCase, or all capitals: a path, name, version, flag or acronym rather than a word. */
const IDENTIFIER = /[\p{L}\p{N}][_/.:@#\\+][\p{L}\p{N}]|\p{Ll}\p{Lu}|^\p{Lu}{2,}$/u;

export interface Tokens {
	/** Anything with a digit, and identifiers. */
	readonly facts: ReadonlySet<string>;
	/** Other words of four or more letters that are not stopwords. */
	readonly words: ReadonlySet<string>;
}

export function significantTokens(text: string): Tokens {
	const facts = new Set<string>();
	const words = new Set<string>();
	for (const raw of text.replace(/(\d),(?=\d{3}(?!\d))/g, "$1").split(/[\s"'`“”‘’(){}[\]<>|,;!?…→←⇒=*]+/u)) {
		const token = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}%]+$/gu, "");
		const key = token.toLowerCase();
		if (!token || STOPWORDS.has(key)) continue;
		if (/\p{N}/u.test(token) || IDENTIFIER.test(token)) facts.add(key);
		else if (token.length >= 4) words.add(key);
	}
	return { facts, words };
}

const MEASURES = ["facts", "words", "all"] as const;
type Measure = (typeof MEASURES)[number];
/** Share of the input's distinct tokens that appear in the reply; null when there is no input, or it has none of that kind. */
export type Retention = Record<Measure, number | null>;

export function retention(input: Tokens | undefined, reply: string | null): Retention {
	if (!input) return { facts: null, words: null, all: null };
	const kept = significantTokens(reply ?? "");
	const count = (from: ReadonlySet<string>, to: ReadonlySet<string>): number => from.values().reduce((sum, token) => sum + (to.has(token) ? 1 : 0), 0);
	const facts = count(input.facts, kept.facts);
	const words = count(input.words, kept.words);
	const share = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);
	return {
		facts: share(facts, input.facts.size),
		words: share(words, input.words.size),
		all: share(facts + words, input.facts.size + input.words.size),
	};
}

/** What a chain would have done under one limit. */
interface Outcome {
	readonly attempts: number;
	/** Why each retry was made. */
	readonly causes: readonly Cause[];
	readonly final: string | null;
	readonly guards: readonly Guard[];
	readonly unresolved: boolean;
}

function settle(chain: Chain, limit: number): Outcome {
	const causes: Cause[] = [];
	const last = chain.attempts.at(-1)!;
	for (const attempt of chain.attempts) {
		const cause = attempt.bytes > limit ? "length" : (attempt.guards[0] ?? null);
		if (attempt === last) {
			const final = chain.final === undefined ? last.reply : chain.final;
			return { attempts: causes.length + 1, causes, final, guards: chain.finalGuards, unresolved: cause !== null && last.attempt < TRIES };
		}
		if (cause === null) return { attempts: causes.length + 1, causes, final: attempt.reply, guards: [], unresolved: false };
		causes.push(cause);
	}
	throw new Error("unreachable: a chain has at least one attempt");
}

const round = (value: number): number => Math.round(value * 10_000) / 10_000;
const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);
const roundedMean = (values: readonly number[]): number | null => {
	const value = mean(values);
	return value === null ? null : round(value);
};
const known = (values: readonly (number | null)[]): number[] => values.filter((value) => value !== null);

function tally(keys: readonly string[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const key of keys.toSorted()) counts[key] = (counts[key] ?? 0) + 1;
	return counts;
}

const meanRetention = (rows: readonly Retention[]): Retention => ({
	facts: roundedMean(known(rows.map((row) => row.facts))),
	words: roundedMean(known(rows.map((row) => row.words))),
	all: roundedMean(known(rows.map((row) => row.all))),
});

/** Two-sided exact sign test; ties carry no information and are left out by the caller. */
export function signTest(higher: number, lower: number): number {
	const n = higher + lower;
	let term = 1;
	let tail = 0;
	for (let k = 0; k <= Math.min(higher, lower); k++) {
		tail += term;
		term = (term * (n - k)) / (k + 1);
	}
	return Math.min(1, (2 * tail) / 2 ** n);
}

/** One chain with everything the summaries need, computed once per limit. */
interface Replayed {
	readonly chain: Chain;
	readonly first: Retention;
	readonly byLimit: ReadonlyMap<number, Outcome & { readonly retention: Retention }>;
}

export interface ArmAtLimit {
	readonly limit: number;
	readonly firstFit: number;
	readonly firstFitRate: number;
	readonly attempts: number;
	readonly retries: number;
	readonly retryCauses: Record<string, number>;
	readonly retriedChains: number;
	/** Chains that needed at least one retry, over all chains. */
	readonly retryRate: number;
	readonly finalFit: number;
	readonly finalFitRate: number;
	readonly finalBytesMean: number | null;
	readonly finalGuards: Record<string, number>;
	readonly unresolved: number;
	readonly finalRetention: Retention;
	/** What the retries did to the lines they shortened: the same chains, first reply against kept line. */
	readonly retriedRetention: { readonly first: Retention; readonly final: Retention };
}

export interface ArmSummary {
	readonly chains: number;
	readonly withInput: number;
	readonly recordedAttempts: number;
	readonly recordedRetryCauses: Record<string, number>;
	readonly firstBytes: { readonly min: number; readonly median: number; readonly max: number; readonly mean: number | null };
	readonly firstGuards: Record<string, number>;
	readonly firstRetention: Retention;
	readonly limits: readonly ArmAtLimit[];
}

function summarizeArm(rows: readonly Replayed[], limits: readonly number[]): ArmSummary {
	const firsts = rows.map((row) => row.chain.attempts[0]!);
	const sizes = firsts.map((attempt) => attempt.bytes).sort((a, b) => a - b);
	const middle = sizes.length / 2;
	return {
		chains: rows.length,
		withInput: rows.filter((row) => row.chain.input !== undefined).length,
		recordedAttempts: rows.reduce((sum, row) => sum + row.chain.attempts.length, 0),
		recordedRetryCauses: tally(rows.flatMap((row) => row.chain.attempts.flatMap((attempt) => attempt.retry ?? []))),
		firstBytes: { min: sizes[0]!, median: (sizes[Math.ceil(middle) - 1]! + sizes[Math.floor(middle)]!) / 2, max: sizes.at(-1)!, mean: roundedMean(sizes) },
		firstGuards: tally(firsts.flatMap((attempt) => attempt.guards)),
		firstRetention: meanRetention(rows.map((row) => row.first)),
		limits: limits.map((limit) => {
			const outcomes = rows.map((row) => row.byLimit.get(limit)!);
			const retried = rows.filter((row) => row.byLimit.get(limit)!.attempts > 1);
			const firstFit = firsts.filter((attempt) => attempt.bytes <= limit).length;
			const finalFit = outcomes.filter((outcome) => outcome.final !== null && utf8Bytes(outcome.final) <= limit).length;
			return {
				limit,
				firstFit,
				firstFitRate: round(firstFit / rows.length),
				attempts: outcomes.reduce((sum, outcome) => sum + outcome.attempts, 0),
				retries: outcomes.reduce((sum, outcome) => sum + outcome.causes.length, 0),
				retryCauses: tally(outcomes.flatMap((outcome) => outcome.causes)),
				retriedChains: retried.length,
				retryRate: round(retried.length / rows.length),
				finalFit,
				finalFitRate: round(finalFit / rows.length),
				finalBytesMean: roundedMean(outcomes.flatMap((outcome) => (outcome.final === null ? [] : utf8Bytes(outcome.final)))),
				finalGuards: tally(outcomes.flatMap((outcome) => outcome.guards)),
				unresolved: outcomes.filter((outcome) => outcome.unresolved).length,
				finalRetention: meanRetention(outcomes.map((outcome) => outcome.retention)),
				retriedRetention: { first: meanRetention(retried.map((row) => row.first)), final: meanRetention(retried.map((row) => row.byLimit.get(limit)!.retention)) },
			};
		}),
	};
}

interface Pair {
	readonly task: string;
	readonly reference: Replayed;
	readonly variant: Replayed;
}

export interface PairedDifference {
	readonly pairs: number;
	/** Variant minus reference. */
	readonly meanDifference: number | null;
	readonly tasksHigher: number;
	readonly tasksLower: number;
	readonly tasksTied: number;
	readonly signP: number;
}

/** The sign test is over tasks: repetitions of one task are not independent, so each task counts once with the mean of its pairs. */
function paired(pairs: readonly Pair[], value: (row: Replayed) => number | null): PairedDifference {
	const tasks = new Map<string, number[]>();
	const all: number[] = [];
	for (const pair of pairs) {
		const from = value(pair.reference);
		const to = value(pair.variant);
		if (from === null || to === null) continue;
		all.push(to - from);
		const task = tasks.get(pair.task);
		if (task) task.push(to - from);
		else tasks.set(pair.task, [to - from]);
	}
	const byTask = [...tasks.values()].map((differences) => round(mean(differences)!));
	const higher = byTask.filter((difference) => difference > 0).length;
	const lower = byTask.filter((difference) => difference < 0).length;
	return { pairs: all.length, meanDifference: roundedMean(all), tasksHigher: higher, tasksLower: lower, tasksTied: byTask.length - higher - lower, signP: round(signTest(higher, lower)) };
}

const pairedRetention = (pairs: readonly Pair[], value: (row: Replayed) => Retention): Record<Measure, PairedDifference> => ({
	facts: paired(pairs, (row) => value(row).facts),
	words: paired(pairs, (row) => value(row).words),
	all: paired(pairs, (row) => value(row).all),
});

export interface ComparisonAtLimit {
	readonly limit: number;
	readonly firstFitGained: number;
	readonly firstFitLost: number;
	readonly retryRate: PairedDifference;
	readonly retryCallsDifference: number;
	readonly finalRetention: Record<Measure, PairedDifference>;
	readonly newGuardPairs: number;
	readonly newFinalOvers: number;
	/** `passes` needs a lower retry rate, no lower mean retention of facts or of all tokens, and no new guard or final over. */
	readonly verdict: { readonly cutsRetryRate: boolean; readonly keepsRetention: boolean; readonly addsNoGuards: boolean; readonly passes: boolean };
}

export interface Comparison {
	readonly reference: string;
	readonly variant: string;
	readonly pairs: number;
	readonly tasks: number;
	readonly firstBytes: PairedDifference;
	readonly firstRetention: Record<Measure, PairedDifference>;
	readonly limits: readonly ComparisonAtLimit[];
}

export interface RunReport {
	readonly run: string;
	readonly format: Dataset["format"];
	readonly tasks: number;
	readonly arms: Record<string, ArmSummary>;
	readonly comparisons: readonly Comparison[];
	/** Over the smallest limit asked for; `bytes` lists every recorded attempt of the chain. */
	readonly overLimitFirstReplies: readonly { readonly task: string; readonly repetition: number | null; readonly arm: string; readonly bytes: readonly number[] }[];
}

function compareAt(pairs: readonly Pair[], limit: number): ComparisonAtLimit {
	const at = (row: Replayed) => row.byLimit.get(limit)!;
	const count = (test: (pair: Pair) => boolean): number => pairs.filter(test).length;
	const fits = (row: Replayed): boolean => row.chain.attempts[0]!.bytes <= limit;
	const misses = (row: Replayed): boolean => {
		const { final } = at(row);
		return final === null || utf8Bytes(final) > limit;
	};
	const guardsOn = (row: Replayed): Set<Guard> => new Set([...row.chain.attempts[0]!.guards, ...at(row).guards]);
	const retryRate = paired(pairs, (row) => (at(row).attempts > 1 ? 1 : 0));
	const finalRetention = pairedRetention(pairs, (row) => at(row).retention);
	const newGuardPairs = count((pair) => guardsOn(pair.variant).difference(guardsOn(pair.reference)).size > 0);
	const newFinalOvers = count((pair) => misses(pair.variant) && !misses(pair.reference));
	const cutsRetryRate = (retryRate.meanDifference ?? 0) < 0;
	const { facts, all } = finalRetention;
	const keepsRetention = facts.meanDifference !== null && all.meanDifference !== null && facts.meanDifference >= 0 && all.meanDifference >= 0;
	const addsNoGuards = newGuardPairs === 0 && newFinalOvers === 0;
	return {
		limit,
		firstFitGained: count((pair) => fits(pair.variant) && !fits(pair.reference)),
		firstFitLost: count((pair) => !fits(pair.variant) && fits(pair.reference)),
		retryRate,
		retryCallsDifference: pairs.reduce((sum, pair) => sum + at(pair.variant).causes.length - at(pair.reference).causes.length, 0),
		finalRetention,
		newGuardPairs,
		newFinalOvers,
		verdict: { cutsRetryRate, keepsRetention, addsNoGuards, passes: cutsRetryRate && keepsRetention && addsNoGuards },
	};
}

export function replay(dataset: Dataset, limits: readonly number[]): RunReport {
	const sources = new Map<string, Tokens>();
	const rows = dataset.chains.map((chain): Replayed => {
		let source = sources.get(chain.task);
		if (!source && chain.input !== undefined) {
			source = significantTokens(chain.input);
			sources.set(chain.task, source);
		}
		return {
			chain,
			first: retention(source, chain.attempts[0]!.reply),
			byLimit: new Map(limits.map((limit) => {
				const outcome = settle(chain, limit);
				return [limit, { ...outcome, retention: retention(source, outcome.final) }];
			})),
		};
	});
	const arms = Map.groupBy(rows, (row) => row.chain.arm);
	const names = [...arms.keys()].sort();
	// The arm that was production when the run was made.
	const reference = ["baseline", "H"].find((name) => arms.has(name));
	const comparisons = reference === undefined ? [] : names.filter((name) => name !== reference).map((variant): Comparison => {
		const pairs = arms.get(reference)!.flatMap((row): Pair[] => {
			const other = arms.get(variant)!.find(({ chain }) => chain.task === row.chain.task && chain.repetition === row.chain.repetition);
			return other ? [{ task: row.chain.task, reference: row, variant: other }] : [];
		});
		return {
			reference,
			variant,
			pairs: pairs.length,
			tasks: new Set(pairs.map((pair) => pair.task)).size,
			firstBytes: paired(pairs, (row) => row.chain.attempts[0]!.bytes),
			firstRetention: pairedRetention(pairs, (row) => row.first),
			limits: limits.map((limit) => compareAt(pairs, limit)),
		};
	});
	const smallest = Math.min(...limits);
	return {
		run: dataset.name,
		format: dataset.format,
		tasks: new Set(dataset.chains.map((chain) => chain.task)).size,
		arms: Object.fromEntries(names.map((name) => [name, summarizeArm(arms.get(name)!, limits)])),
		comparisons,
		overLimitFirstReplies: dataset.chains
			.filter((chain) => chain.attempts[0]!.bytes > smallest)
			.map((chain) => ({ task: chain.task, repetition: chain.repetition, arm: chain.arm, bytes: chain.attempts.map((attempt) => attempt.bytes) })),
	};
}

const LABELS = {
	merge: "arms differ in a byte-target sentence on the first request",
	ab: "arms differ in the system prompt, not in a byte target",
} as const;
const PROXY = "Retention is a lexical proxy: the share of the input's distinct numbers, identifiers and words found verbatim in the line. It is not semantic quality.";

const percent = (value: number | null): string => (value === null ? "-" : `${(value * 100).toFixed(1)}%`);
const points = (value: number | null): string => (value === null ? "-" : `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)}`);
const counts = (record: Record<string, number>): string => Object.entries(record).map(([key, value]) => `${key} ${value}`).join(", ") || "none";
const table = (head: readonly string[], body: readonly (readonly (string | number)[])[]): string =>
	[head, head.map(() => "---"), ...body].map((row) => `| ${row.join(" | ")} |`).join("\n");

function render(reports: readonly RunReport[]): string {
	const out = [PROXY];
	for (const report of reports) {
		const arms = Object.entries(report.arms);
		out.push(
			`## ${report.run} (${LABELS[report.format]}; ${report.tasks} tasks)`,
			table(
				["arm", "limit", "first fit", "retried chains", "retry calls", "attempts", "final fit", "final guards", "unresolved", "mean final bytes"],
				arms.flatMap(([name, arm]) => arm.limits.map((row) => [
					name, row.limit, `${row.firstFit}/${arm.chains} (${percent(row.firstFitRate)})`, `${row.retriedChains}/${arm.chains} (${percent(row.retryRate)})`,
					`${row.retries} (${counts(row.retryCauses)})`, row.attempts, `${row.finalFit}/${arm.chains} (${percent(row.finalFitRate)})`, counts(row.finalGuards), row.unresolved, row.finalBytesMean ?? "-",
				])),
			),
			table(
				["arm", "line", ...MEASURES],
				arms.flatMap(([name, arm]) => [
					[name, `first reply (${arm.withInput} with input; guards: ${counts(arm.firstGuards)})`, ...MEASURES.map((measure) => percent(arm.firstRetention[measure]))],
					...arm.limits.flatMap((row) => [
						[name, `final at ${row.limit}`, ...MEASURES.map((measure) => percent(row.finalRetention[measure]))],
						[name, `retried at ${row.limit} (${row.retriedChains}): first to final`, ...MEASURES.map((measure) => `${percent(row.retriedRetention.first[measure])} to ${percent(row.retriedRetention.final[measure])}`)],
					]),
				]),
			),
		);
		for (const comparison of report.comparisons) {
			const difference = (name: string, value: PairedDifference, show: (value: number | null) => string) =>
				[name, show(value.meanDifference), value.tasksHigher, value.tasksLower, value.tasksTied, value.signP];
			out.push(
				`### ${comparison.variant} minus ${comparison.reference}: ${comparison.pairs} pairs over ${comparison.tasks} tasks`,
				table(
					["measure", "mean paired difference", "tasks higher", "tasks lower", "tasks tied", "sign p"],
					[
						difference("first reply bytes", comparison.firstBytes, (value) => (value === null ? "-" : value.toFixed(1))),
						...MEASURES.map((measure) => difference(`first retention, ${measure} (points)`, comparison.firstRetention[measure], points)),
						...comparison.limits.flatMap((row) => [
							difference(`retry rate at ${row.limit} (points)`, row.retryRate, points),
							...MEASURES.map((measure) => difference(`final retention at ${row.limit}, ${measure} (points)`, row.finalRetention[measure], points)),
						]),
					],
				),
				...comparison.limits.map(({ limit, verdict, ...row }) =>
					`At ${limit}: first fit gained on ${row.firstFitGained} pairs and lost on ${row.firstFitLost}; retry calls ${row.retryCallsDifference > 0 ? "+" : ""}${row.retryCallsDifference}; ` +
					`pairs with a new guard ${row.newGuardPairs}, new final overs ${row.newFinalOvers}. ` +
					`Cuts retry rate: ${verdict.cutsRetryRate}. Keeps retention: ${verdict.keepsRetention}. Adds no guards: ${verdict.addsNoGuards}. Passes: ${verdict.passes}.`),
			);
		}
		out.push(
			"First replies over the smallest limit:",
			table(
				["task", "repetition", "arm", "bytes by attempt"],
				report.overLimitFirstReplies.map((row) => [row.task.slice(0, 14), row.repetition ?? "-", row.arm, row.bytes.join(" > ")]),
			),
		);
	}
	return out.join("\n\n");
}

export function main(args: string[]): string {
	const { values } = parseArgs({ args, options: { run: { type: "string", multiple: true }, limit: { type: "string", multiple: true }, json: { type: "boolean" } } });
	if (!values.run) throw new Error("usage: replay-length.ts --run <directory or jsonl> [--run ...] [--limit 512,544] [--json]");
	const limits = [...new Set((values.limit ?? [String(DEFAULT_LIMIT)]).flatMap((list) => list.split(",")).map(Number))].sort((a, b) => a - b);
	if (limits.some((limit) => !Number.isSafeInteger(limit) || limit <= 0)) throw new Error("--limit takes positive byte counts");
	const reports = values.run.map((path) => replay(loadDataset(path), limits));
	return values.json ? JSON.stringify({ limits, proxy: PROXY, datasets: reports }, null, 2) : render(reports);
}

if (import.meta.main) console.log(main(Bun.argv.slice(2)));
