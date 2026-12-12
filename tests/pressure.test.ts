import { describe, expect, mock, test } from "bun:test";
import type { ContextEvent, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ContextPressure } from "../src/pressure.ts";

type Message = ContextEvent["messages"][number];

function context(tokens: number, contextWindow = 1000, kind: "main" | "sub" = "main"): ExtensionContext {
	return {
		agent: { kind, id: "secret-agent" },
		getContextUsage: () => ({ tokens, contextWindow, percent: 100 * tokens / contextWindow }),
		getSystemPrompt: () => ["secret", "🌐"],
	} as unknown as ExtensionContext;
}

function assistant(nonMessageTokens?: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text: "é" }],
		contextSnapshot: nonMessageTokens === undefined ? undefined : { nonMessageTokens, promptTokens: 777 },
	} as Message;
}

describe("context pressure", () => {
	test("keeps view, current text, system bytes, earlier system/tools and current host capacity separate", () => {
		const pressure = new ContextPressure();
		expect(pressure.status()).toBeUndefined();
		const turn = Object.freeze([
			{ role: "user", content: "secret", timestamp: 1 },
			assistant(27),
			{ role: "toolResult", content: [{ type: "text", text: "🌏" }, { type: "text", text: "!" }] },
			assistant(33),
		] as Message[]);
		const warning = pressure.observe(context(810), 123, turn);
		expect(pressure.status()).toBe(
			"context pressure (main, last sample): host estimate 810/1000 tokens (81%), 190 tokens remaining; " +
			"history view 123 bytes; turn text 15 bytes; system text 10 bytes; system/tools (prior host estimate) 33 tokens",
		);
		expect(warning).toContain(pressure.status()!);
		expect(`${warning}${JSON.stringify(pressure)}`).not.toContain("secret");
		// No carry-over of a prior overhead or of text removed by a history rewrite.
		expect(pressure.observe(context(820), 123, [assistant(44), assistant()])).toBeUndefined();
		expect(pressure.status()).toContain("turn text 4 bytes");
		expect(pressure.status()).toContain("system/tools (prior host estimate) unknown");
	});

	test("a child has independent warnings and no inferred turn, tool split or addition of overlapping bytes", () => {
		const main = new ContextPressure();
		const child = new ContextPressure();
		expect(main.observe(context(905), 123, [])).toContain("turn text 0 bytes");
		const ctx = context(905, 1000, "sub");
		const warning = child.observe(ctx, 6);
		expect(warning).toContain("context pressure (child,");
		expect(warning).toContain("95 tokens remaining");
		expect(warning).toContain("history view 6 bytes; turn text unknown; system text 10 bytes (may include view)");
		expect(warning).toContain("system/tools (prior host estimate) unknown");
		child.reset();
		expect(child.status()).toBeUndefined();
		expect(child.observe(ctx, 6)).toBe(warning);
		expect(main.observe(context(905))).toBeUndefined();
	});

	test("warns once per rising band until recovery below 70%, even with retries and missing data", () => {
		const pressure = new ContextPressure();
		const warn = (used: number) => pressure.observe(context(used)) !== undefined;
		expect([799, 800, 800, 799, 810, 899, 900, 949, 950, 990].map(warn)).toEqual(
			[false, true, false, false, false, false, true, false, true, false],
		);
		expect(pressure.observe({} as ExtensionContext)).toBeUndefined();
		expect(pressure.status()).toContain("remaining unknown");
		expect([990, 700, 905, 699, 1100, 950].map(warn)).toEqual([false, false, false, false, true, false]);
		pressure.reset();
		expect(pressure.observe(context(1100))).toContain("1100/1000 tokens (110%), 0 tokens remaining");
	});

	test("does not guess tokens from a percent, a model window, bytes or a previous estimate", () => {
		const pressure = new ContextPressure();
		for (const usage of [
			undefined, null, { percent: 100 }, { tokens: 999, contextWindow: 0 }, { tokens: 999, contextWindow: -1 },
			...[-1, 900.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "secret", null].flatMap((value) => [
				{ tokens: value, contextWindow: 1000, percent: 100 }, { tokens: 990, contextWindow: value, percent: 100 },
			]),
		]) {
			const ctx = { getContextUsage: () => usage, model: { contextWindow: 1000 } } as unknown as ExtensionContext;
			expect(pressure.observe(ctx, 1_000_000, [assistant(990)])).toBeUndefined();
			expect(pressure.status()).toContain("host estimate unknown, remaining unknown");
			expect(pressure.status()).not.toContain("secret");
		}
		const ctx = context(0);
		ctx.getContextUsage = () => ({ tokens: 0, contextWindow: 1000, percent: 100 });
		expect(pressure.observe(ctx, NaN, [assistant(-1)])).toBeUndefined();
		expect(pressure.status()).toContain("0/1000 tokens (0%), 1000 tokens remaining; history view unknown");
		expect(pressure.status()).toContain("system/tools (prior host estimate) unknown");
	});

	test("a failed probe loses only its measurement, never emits its error or stops the caller", () => {
		const pressure = new ContextPressure();
		const fail = () => { throw new Error("secret exception"); };
		const ctx = context(970);
		Object.defineProperties(ctx, { getSystemPrompt: { get: fail }, agent: { get: fail } });
		const broken = Object.defineProperty(assistant(), "content", { get: fail });
		const warning = pressure.observe(ctx, 0, [broken]);
		expect(warning).toContain("30 tokens remaining");
		expect(warning).toContain("history view 0 bytes; turn text unknown; system text unknown");
		expect(warning).not.toContain("secret");
		ctx.getContextUsage = fail;
		expect(pressure.observe(ctx, 0, [])).toBeUndefined();
		expect(pressure.status()).toContain("remaining unknown; history view 0 bytes; turn text 0 bytes");
		expect(pressure.observe(new Proxy(ctx, { get: fail }))).toBeUndefined();
		expect(pressure.status()).not.toContain("secret");
	});

	test("reads host usage once, never serializes or walks opaque content, requests maintenance or notifies", () => {
		const pressure = new ContextPressure();
		const ctx = context(980);
		const usage = mock(ctx.getContextUsage);
		const forbidden = mock(() => { throw new Error("unexpected side effect"); });
		Object.assign(ctx, {
			getContextUsage: usage, compact: forbidden, abort: forbidden, ui: { notify: forbidden },
			sessionManager: { getBranch: forbidden, getEntries: forbidden }, getContextBreakdown: forbidden,
		});
		const message = {
			role: "assistant", timestamp: 1, toJSON: forbidden,
			content: [
				{ type: "text", text: "x" }, { type: "image", get data() { return forbidden(); } },
				{ type: "toolCall", get arguments() { return forbidden(); } }, { type: "thinking", get thinking() { return forbidden(); } },
			],
			get providerPayload() { return forbidden(); }, get details() { return forbidden(); },
		} as unknown as Message;
		expect(pressure.observe(ctx, 111, [message])).toContain("turn text 1 bytes");
		pressure.status();
		expect(usage).toHaveBeenCalledTimes(1);
		expect(forbidden).not.toHaveBeenCalled();
	});

	test("bounds work on huge tool loops, text parts and prompts, marking lower bounds instead of false totals", () => {
		const pressure = new ContextPressure();
		const ctx = context(1);
		const huge = "é".repeat(1_048_577);
		ctx.getSystemPrompt = () => [huge];
		const unread = mock(() => { throw new Error("too far"); });
		const old = Object.defineProperty(assistant(), "content", { get: unread });
		expect(pressure.observe(ctx, 0, [old, { role: "user", content: huge, timestamp: 2 }])).toBeUndefined();
		expect(pressure.status()).toContain("turn text >=1048577 bytes; system text >=1048577 bytes");
		const parts = Array(10000).fill({ type: "text", text: "x" });
		Object.defineProperty(parts, 5000, { get: unread });
		pressure.observe(ctx, 0, [old, { role: "user", content: parts, timestamp: 3 }]);
		expect(pressure.status()).toContain("turn text >=4095 bytes");
		expect(unread).not.toHaveBeenCalled();
	});
});
