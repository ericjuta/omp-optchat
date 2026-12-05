import { describe, expect, test } from "bun:test";
import { launchArgs, type HostLaunch } from "../scripts/evidence/host.ts";
import { startOfflineServer, type FixtureReply } from "../scripts/evidence/offline-server.ts";

const EXTENSION = "/ext/evidence-extension.ts";

const LAUNCH: HostLaunch = {
	omp: "omp",
	plugin: "/plugin",
	memory: "/memory",
	sessionDir: "/sessions",
	cwd: "/cwd",
	main: "openrouter/main-model",
	compressor: "openrouter/compressor-model",
	metricsFile: "/metrics.jsonl",
	admissionFile: "/admission.json",
	allowance: 80,
	usdAllowance: 1,
	usdPerCall: 0.01,
	usdPerFallbackCall: 0.2,
	compressorMaxTokens: 512,
	viewBytes: 4096,
	env: {},
	optchat: true,
	extraArgs: [],
	tools: null,
};

describe("host launch contract", () => {
	test("optchat:false adds --no-optchat and keeps the extension", () => {
		const args = launchArgs({ ...LAUNCH, optchat: false }, EXTENSION);
		expect(args).toContain("--no-optchat");
		expect(args.slice(args.indexOf("-e"), args.indexOf("-e") + 2)).toEqual(["-e", EXTENSION]);
	});

	// OMP 19 rejects --no-tools together with -e, so it must never appear in a launch.
	test("null tools exposes no built-in tool through an empty --tools value", () => {
		const args = launchArgs(LAUNCH, EXTENSION);
		expect(args).not.toContain("--no-tools");
		expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
	});

	test("a tool list names the built-in tools to expose", () => {
		const args = launchArgs({ ...LAUNCH, tools: ["task", "work"] }, EXTENSION);
		expect(args).not.toContain("--no-tools");
		expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", "task,work"]);
	});

	test("an empty tool list is rejected: null is the only way to expose no built-in tool", () => {
		expect(() => launchArgs({ ...LAUNCH, tools: [] }, EXTENSION)).toThrow(RangeError);
	});
});

async function post(baseUrl: string, body: unknown): Promise<Response> {
	return fetch(`${baseUrl}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("offline fixture server", () => {
	test("serves scripted SSE to a fixture model and records the request", async () => {
		const seen: string[] = [];
		const reply = (request: { model: string | null }): FixtureReply => {
			seen.push(request.model ?? "");
			return { text: "scripted answer" };
		};
		const server = await startOfflineServer({ reply });
		try {
			expect(server.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
			const response = await post(server.baseUrl, { model: "optchat-smoke-chat", stream: true, messages: [] });
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/event-stream");
			const text = await response.text();
			expect(text).toContain("scripted answer");
			expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
			expect(seen).toEqual(["optchat-smoke-chat"]);
			expect(server.requests.length).toBe(1);
			expect(server.violations).toEqual([]);
		} finally {
			await server.close();
		}
	});

	test("accepts the optchat-smoke/<model> namespace", async () => {
		const server = await startOfflineServer({ reply: () => ({ text: "ok" }) });
		try {
			const response = await post(server.baseUrl, { model: "optchat-smoke/optchat-smoke-compact", stream: true });
			expect(response.status).toBe(200);
			expect(server.violations).toEqual([]);
		} finally {
			await server.close();
		}
	});

	test("refuses a non-fixture model with HTTP 500 before the reply hook runs", async () => {
		let calls = 0;
		const server = await startOfflineServer({
			reply: () => {
				calls += 1;
				return { text: "must not be served" };
			},
		});
		try {
			const response = await post(server.baseUrl, { model: "openrouter/main-model", stream: true });
			expect(response.status).toBe(500);
			expect(await response.text()).not.toContain("must not be served");
			expect(calls).toBe(0);
			expect(server.requests.map((request) => request.model)).toEqual(["openrouter/main-model"]);
			expect(server.violations).toEqual(["non-fixture model openrouter/main-model"]);
		} finally {
			await server.close();
		}
	});

	test("answers a registration probe 404 without recording it", async () => {
		const server = await startOfflineServer({ reply: () => ({ text: "x" }) });
		try {
			// OMP 19.4 GETs a custom provider's model list and engine-detect paths when it registers one.
			const response = await fetch(`${server.baseUrl.replace("/v1", "")}/v1/models`);
			expect(response.status).toBe(404);
			expect(server.violations).toEqual([]);
			expect(server.requests).toEqual([]);
		} finally {
			await server.close();
		}
	});

	test("answers any non-chat route 404 without serving it", async () => {
		const server = await startOfflineServer({ reply: () => ({ text: "must not be served" }) });
		try {
			const origin = server.baseUrl.replace(/\/v1$/, "");
			const posted = await fetch(`${origin}/v1/completions`, { method: "POST", body: "{}" });
			expect(posted.status).toBe(404);
			expect(await posted.text()).not.toContain("must not be served");
			const probed = await fetch(`${origin}/.well-known/serviceinfo`);
			expect(probed.status).toBe(404);
			expect(server.violations).toEqual([]);
			expect(server.requests).toEqual([]);
		} finally {
			await server.close();
		}
	});

	test("a throwing reply hook is refused and recorded with its reason", async () => {
		const server = await startOfflineServer({
			reply: () => {
				throw new Error("script exhausted");
			},
		});
		try {
			const response = await post(server.baseUrl, { model: "optchat-smoke-child", stream: true });
			expect(response.status).toBe(500);
			expect(server.violations).toEqual(["reply hook failed: script exhausted"]);
		} finally {
			await server.close();
		}
	});

	test("close resolves and the port stops accepting connections", async () => {
		const server = await startOfflineServer({ reply: () => ({ text: "x" }) });
		const url = server.baseUrl;
		await server.close();
		await expect(post(url, { model: "optchat-smoke-chat" })).rejects.toThrow();
	});
});
