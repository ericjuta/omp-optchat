/**
 * Offline counterfactual only. At a scripted 82% host sample, compare the unchanged request with
 * the same turn rebuilt under an earlier host-proposed cut. No token model or live compact call.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createOptChat, SYSTEM_BLOCK } from "../src/index.ts";
import { ContextPressure } from "../src/pressure.ts";
import { HOST_COMPACTION_SUMMARY, hostCompactionSummaryInTurn } from "../src/prompts.ts";
import { openFakeHost, type FakeHost, type HostMessage } from "./helpers/fake-host.ts";
import { branchOf, compact, stampOf } from "./helpers/host-compaction.ts";
import { ALL_GATES_OFF, messagesOf, talk } from "./helpers/system1-chat.ts";

const tokensBefore = 82_000; // Input fixture, not derived from the text below.
let host: FakeHost;

beforeEach(async () => {
	host = await openFakeHost(createOptChat(), { flags: ALL_GATES_OFF });
	host.ctx.getSystemPrompt = () => [SYSTEM_BLOCK];
	host.ctx.getContextUsage = () => ({ tokens: tokensBefore, contextWindow: 100_000, percent: 82 });
});

afterEach(async () => { await host.close(); });

function marker(summary: string): HostMessage {
	return { role: "compactionSummary", summary, tokensBefore, timestamp: stampOf(host.user("clock")) } as HostMessage;
}

/** No talk alongside the call: each pair makes exactly two records (tool and echo). */
function pair(step: number, size: number): HostMessage[] {
	const id = `read-${step}`;
	return [
		host.assistant("", { id, name: "read", arguments: { step } }),
		host.toolResult(id, "read", String(step).repeat(size)),
	];
}

/** On a continuation, the real handler waits for queued appends without closing the turn. */
async function commit(messages: HostMessage[]) {
	await host.fire("agent_end", { messages, willContinue: true });
}

/** The fake host runs no gates, so only the frozen view precedes the open turn. */
function expectTurnText(request: unknown[], bytes: number) {
	const pressure = new ContextPressure();
	const warning = pressure.observe(host.ctx, undefined, request.slice(1) as HostMessage[]);
	expect(warning).toContain(`turn text ${bytes} bytes`);
}

describe("earlier host compaction: synthetic replay, no production trigger", () => {
	test("dropping older transcript entries cannot shrink the frozen view or the live request", async () => {
		const older = await talk(host, [], "earlier question");
		const task = host.user("task");
		const all = [...older, task];
		const before = await host.context(all);
		await commit(all);
		const answer = await compact(host, { dropped: older, firstKeptEntryId: "e3", tokensBefore }, branchOf(all));
		expect(answer).toEqual({ compaction: { summary: HOST_COMPACTION_SUMMARY, firstKeptEntryId: "e3", tokensBefore } });
		expect(await host.context([marker(HOST_COMPACTION_SUMMARY), task])).toEqual(before);
		expect(host.aborts).toBe(0);
	});

	for (const size of [400, 10]) {
		test(`keep the last of four complete tool pairs with ${size}-byte results and recover the other three`, async () => {
			const task = host.user("task");
			await host.context([task]);
			const prefix = [task, ...pair(1, size), ...pair(2, size), ...pair(3, size)];
			const kept = pair(4, size);
			const all = [...prefix, ...kept];
			await commit(all);
			const before = messagesOf(await host.context(all));
			expectTurnText(before, 4 + 4 * size);

			// e8 is the assistant calling the fourth tool, never an orphan result.
			const answer = await compact(host, { dropped: [], prefix, firstKeptEntryId: "e8", tokensBefore }, branchOf(all));
			const summary = hostCompactionSummaryInTurn(0, { first: 1, last: 6 });
			expect(answer).toEqual({ compaction: { summary, firstKeptEntryId: "e8", tokensBefore } });
			// Before applying the answer, prove every dropped record can be read, not just the pointer target.
			expect(await host.callTool("zoom", { id: 0, n: 1 })).toContain("task");
			for (let step = 1; step <= 3; step++) {
				expect(await host.callTool("zoom", { id: 2 * step - 1, n: 1 })).toContain(`read {"step":${step}}`);
				expect(await host.callTool("zoom", { id: 2 * step, n: 1 })).toContain(String(step).repeat(size));
			}
			const recovery = marker(summary);
			const after = messagesOf(await host.context([recovery, ...kept]));
			expect(after).toEqual([before[0], recovery, ...kept]);
			expectTurnText(after, 511 + size); // Current UTF-8 recovery marker for id 0 and cut steps 1 to 6.
			expect(host.aborts).toBe(0);
		});
	}

	test("a durable first id is not proof that the proposed drop is durable", async () => {
		const task = host.user("task");
		await host.context([task]);
		const [call, result] = pair(1, 400);
		// Simulate a host-visible result whose append has not completed: withhold its delivery to the log.
		await commit([task, call!]);
		const prefix = [task, call!, result!];
		const all = [...prefix, ...pair(2, 400)];
		const before = await host.context(all);
		const answer = await compact(host, { dropped: [], prefix, firstKeptEntryId: "e4", tokensBefore }, branchOf(all));
		expect(answer).toEqual({ compaction: { summary: hostCompactionSummaryInTurn(0, { first: 1, last: 1 }), firstKeptEntryId: "e4", tokensBefore } });
		expect((await host.command("status"))[0]!.message).toContain("messages: 2; tree nodes:");
		// Withhold the cut, not the result. The original request still works. Deliver the missing append.
		expect(await host.context(all)).toEqual(before);
		await commit(all);
		expect(await host.callTool("zoom", { id: 2, n: 1 })).toContain("1".repeat(400));
		expect(host.aborts).toBe(0);
	});
});
