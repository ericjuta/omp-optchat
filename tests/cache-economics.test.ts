import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { economics } from "../scripts/cache-economics.ts";

const since = "2026-12-10T00:00:00Z", until = "2026-12-11T00:00:00.000Z";
const secret = "DO_NOT_OUTPUT";
const tokens = { input: 10, cacheRead: 80, cacheWrite: 10, output: 4 };
const user = { type: "message", timestamp: since, id: "u", message: { role: "user", content: secret } };
const main = {
	type: "message", timestamp: since, id: "a",
	message: { role: "assistant", provider: "codex-lb", model: secret, duration: 25, ttft: 3, usage: { ...tokens, cost: { total: 2 } } },
};
const journal = {
	type: "model_usage", timestamp: since, id: "j", purpose: "optchat-value", provider: secret,
	usage: { ...tokens, cost: { total: 0.5 } },
};
const compressor = { type: "compressor", at: since, model: `codex-lb/${secret}`, attempt: 1, costUsd: 1, ...tokens, latencyMs: 12, waitMs: 4 };
const judgment = {
	type: "judgment", at: since, gate: "value-score", calls: 4, failures: 1, unknownCost: 2, reportedUsd: 0.5, input: 9, output: 3, ms: 25,
};
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\r\n");

async function fixture(run: (root: string) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), `${secret}-`));
	try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("turn starts, continuations, other auxiliaries and forked child journals stay distinct", () => fixture(async root => {
	const project = join(root, "sessions", "project");
	const child = join(project, "parent");
	await mkdir(child, { recursive: true });
	const path = `${child}.jsonl`;
	const raw = lines(user, main, journal, { type: "message", message: { role: "toolResult", content: `a\u2028${secret.repeat(10000)}\u2029b` } },
		{ ...main, id: "b", message: { ...main.message, provider: secret, usage: { input: 20 }, stopReason: "aborted" } },
		{ ...journal, id: "title", provider: "codex-lb", purpose: "title" });
	await writeFile(path, raw);
	await utimes(path, 1, 1); // Even copied logs use event time, not file creation or modification time.
	await writeFile(join(project, "changes.jsonl"), lines({ ...main, id: "not-a-call" }));
	await writeFile(join(project, "sibling.jsonl"), lines(user, main, journal, { ...main, id: "c" }));
	await writeFile(join(child, "nested.jsonl"), lines({ type: "custom_message", timestamp: since, id: "custom" },
		{ ...main, id: "d", message: { role: "assistant", stopReason: "error", errorMessage: secret } }));
	const result = await economics({ since, until, sessions: [root, path], metrics: [] });
	expect(result.inputs).toEqual({ sessionFiles: 3, childFiles: 1, metricFiles: 0 });
	expect(result.skipped.session.malformed).toBe(0);
	expect(result.forks).toEqual({ duplicates: 3, missingId: 0 });
	expect(result.turns.starts).toEqual({ user: 1, custom: 1 });
	expect(result.turns.first.map(g => g.calls)).toEqual([1, 0, 1]);
	expect(result.turns.continuation.map(g => g.calls)).toEqual([1, 1, 0]);
	expect(result.main.children.map(g => g.calls)).toEqual([0, 0, 1]);
	expect(result.main.topLevel.map(g => g.calls)).toEqual([2, 1, 0]);
	expect(result.main).toMatchObject({ calls: 4, input: 40, output: 8, reportedUsd: 4, unknownCost: 2,
		incompleteTokens: 2, errorsOrAborts: 2, cacheReadShare: 0.8, promptTokens: 200, meanTtftMs: 3, meanDurationMs: 25 });
	expect(result.main.byProvider[0]).toMatchObject({ provider: "codex-lb", meanReportedUsd: 2 });
	expect(result.main.byProvider[1]?.cacheReadShare).toBeNull();
	expect(result.otherAuxiliary[0]?.calls).toBe(1);
	expect(result.judgments.sessionByProvider[1]?.calls).toBe(1);
	expect(result.totals).toEqual({ judgmentSource: "session", reportedUsd: 4.5, unknownCost: 2, billedUsd: null });
	expect(result.turns.windowPerStart.reportedUsd).toBe(2.25);
	expect(result.turns.windowPerStart.compressor).toBeNull();
	expect(await readFile(path, "utf8")).toBe(raw);
	expect(JSON.stringify(result)).not.toContain(secret);
}));

test("counts compressor attempts, legacy rows and judgment batches once, without guessing missing routes", () => fixture(async root => {
	const path = join(root, "metrics.jsonl"), alias = join(root, "alias");
	const session = join(root, "session.jsonl");
	await writeFile(session, lines(user, main, journal));
	const raw = lines(compressor, { ...compressor, attempt: 2, costUsd: null, error: secret, retry: secret, stopReason: "error" },
		{ ...compressor, type: undefined, model: `${secret}/id`, costUsd: 0 },
		{ type: "compressor", at: since, model: "bare" }, judgment,
		{ ...judgment, gate: "rules", calls: 2, failures: 0, unknownCost: 0, reportedUsd: null },
		{ ...judgment, gate: secret }, { ...judgment, failures: 5 }, { type: "rules", at: since },
		{ type: "cache-hook", at: since, route: "other", wait: "timeout", waitMs: 1001, mode: "anthropic-breakpoints" },
		{ type: "host-compaction", at: since }, { type: "request-refusal", at: since, reason: secret });
	await writeFile(path, raw);
	await symlink(path, alias);
	const result = await economics({ since, until, sessions: [session], metrics: [path, root, alias] });
	expect(result.inputs.metricFiles).toBe(1);
	expect(result.compressor).toMatchObject({ calls: 4, unknownCost: 2, zeroReportedCost: 1, reportedUsd: 1,
		attempts: { first: 2, unknown: 1, waitMs: 12, missingWait: 1 }, retries: { calls: 1, errorsOrAborts: 1, durationMs: 12 } });
	expect(result.compressor.byProvider.map(group => group.calls)).toEqual([2, 1, 1]);
	expect(result.judgments.metrics).toMatchObject({ calls: 6, failures: 1, unknownCost: 4, input: 18, reportedUsd: 0.5 });
	expect(result.judgments.byGate.find(group => group.gate === "value-score")).toMatchObject({ metrics: { calls: 4 }, session: { calls: 1 } });
	expect(result.totals).toEqual({ judgmentSource: "metrics", reportedUsd: 3.5, unknownCost: 6, billedUsd: null });
	expect(result.turns.windowPerStart.compressor?.calls).toBe(4);
	expect(result.turns.windowPerStart.judgments?.calls).toBe(6);
	expect(result.turns.windowPerStart).toMatchObject({ input: 58, output: 22, unknownCost: 6,
		main: { cacheRead: 80 }, compressor: { cacheRead: 240 }, judgments: { cacheRead: null } });
	expect(result.cacheHooks[1]).toMatchObject({ timeout: 1, waitMs: 1001, mutated: 1 });
	expect(result.host).toEqual({ compactions: 1, refusals: 1 });
	expect(result.skipped.metrics).toMatchObject({ incompatible: 2, otherType: 1 });
	expect(JSON.stringify(result)).not.toContain(secret);
	expect(await readFile(path, "utf8")).toBe(raw);
}));

test("strict half-open UTC bounds, malformed lines and unknown costs do not yield fake rates", () => fixture(async root => {
	const session = join(root, "s"), sink = join(root, "m");
	await writeFile(session, lines({ ...user, timestamp: "2026-12-09T23:59:59Z" }, { ...main, timestamp: until },
		{ ...main, timestamp: "2026-02-30T00:00:00Z" }, null, [],
		{ ...main, id: undefined, message: { role: "assistant", usage: { input: -1, cost: { total: "1" } } } }) + '\n{"torn":');
	await writeFile(sink, lines({ ...compressor, at: until }, { ...compressor, at: "bad" }, { ...judgment, calls: -1 }) + '\n{');
	const opts = { since, until, sessions: [session], metrics: [sink] };
	const report = await economics(opts);
	expect(report.skipped.session).toMatchObject({ outsideWindow: 2, noTimestamp: 1, malformed: 3 });
	expect(report.skipped.metrics).toMatchObject({ outsideWindow: 1, noTimestamp: 1, malformed: 1, incompatible: 1 });
	expect(report.forks.missingId).toBe(1);
	expect(report.main).toMatchObject({ input: 0, unknownCost: 1, meanReportedUsd: null, cacheReadShare: null, meanTtftMs: null });
	expect(report.turns.unanchored[2]?.calls).toBe(1);
	expect(report.turns.windowPerStart.reportedUsd).toBeNull();
	expect(report.totals.judgmentSource).toBe("unobserved");
	for (const bad of [until, "2026-12-10", "2026-12-10T00:00:00+01:00"]) await expect(economics({ ...opts, since: bad })).rejects.toThrow();
	await expect(economics({ ...opts, metrics: [root] })).rejects.toThrow();
	await expect(economics({ ...opts, metrics: [], sessions: [] })).rejects.toThrow();
}));

test("CLI stdout and stderr are aggregate-only even for arbitrary labels and missing paths", () => fixture(async root => {
	const path = join(root, secret);
	await writeFile(path, lines({ ...journal, id: secret, purpose: secret, model: secret, provider: secret },
		{ ...main, message: { ...main.message, content: secret, stopReason: secret, errorMessage: secret } }));
	const run = (file: string) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cache-economics.ts"),
		"--sessions", file, "--since", since, "--until", until]);
	const ok = run(path);
	expect(ok.exitCode).toBe(0);
	expect(ok.stderr.length).toBe(0);
	expect(ok.stdout.toString()).not.toContain(secret);
	expect(JSON.parse(ok.stdout.toString()).main.calls).toBe(1);
	const fail = run(`${path}.missing`);
	expect(fail.exitCode).toBe(1);
	expect(fail.stdout.length).toBe(0);
	expect(fail.stderr.toString()).toContain("Usage:");
	expect(fail.stderr.toString()).not.toContain(secret);
}));

test("recent root starts distinguish terminal replies and tool loops without exporting journal labels", () => fixture(async root => {
	const previous = { ...main, timestamp: "2026-12-09T23:55:00Z", message: { ...main.message, stopReason: "stop" } };
	const cold = { ...main, id: "cold", message: { ...main.message, stopReason: "toolUse", usage: { ...tokens, cacheRead: 0 } } };
	const custom = { type: "custom_message", id: "report", timestamp: since };
	const empty = { ...cold, id: "empty", message: { ...cold.message, usage: { input: 0, cacheRead: 0, cacheWrite: 0 } } };
	const path = join(root, "parent");
	await mkdir(path);
	await writeFile(`${path}.jsonl`, lines(previous, user, cold, journal));
	await writeFile(join(path, "child.jsonl"), lines(previous, user, cold, custom, main));
	await writeFile(join(root, "sibling.jsonl"), lines(previous, user, cold, { ...custom, id: "fork" }, { ...main, id: "hit" },
		{ ...user, id: "question" }, empty, { ...user, id: "switch" }, { ...main, id: "changed", message: { ...main.message, model: "different" } },
		{ ...user, id: "late" }, { ...main, id: "gap", message: { ...main.message, model: "different" }, timestamp: "2026-12-10T00:05:01Z" }));
	const report = await economics({ since, until, sessions: [root], metrics: [] });
	const rows = report.turns.recentCodexLbRootStarts;
	expect(rows.reduce((total, row) => total + row.calls, 0)).toBe(3);
	expect(rows.find(r => r.boundary === "user" && r.previousStop === "stop")).toMatchObject({ calls: 1, zeroReadPrompts: 1, warmToZero: 1 });
	expect(rows.find(r => r.boundary === "custom" && r.previousStop === "toolUse")).toMatchObject({ calls: 1, cacheReadShare: 0.8 });
	expect(rows.find(r => r.boundary === "user" && r.previousStop === "other")).toMatchObject({ calls: 1, completePrompts: 0, warmToZero: 0 });
	expect(JSON.stringify(report)).not.toContain(secret);
}));
