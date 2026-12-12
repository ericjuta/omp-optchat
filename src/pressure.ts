import { Buffer } from "node:buffer";
import type { ContextEvent, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type AgentMessage = ContextEvent["messages"][number];

/** A missing or broken host accessor loses only that measurement. Never retain the exception. */
function read<T>(sample: () => T): T | undefined {
	try {
		return sample();
	} catch {
		return undefined;
	}
}

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Bound both the number of items visited and the text scanned, even for a single huge tool result. */
class TextBytes {
	private items = 4096;
	private units = 1_048_576;
	private bytes = 0;

	visit(text: string): boolean {
		if (--this.items < 0) return false;
		if (typeof text !== "string") throw new TypeError();
		this.units -= text.length;
		// Each UTF-16 code unit requires at least one UTF-8 byte. Do not scan an oversized string.
		this.bytes += this.units < 0 ? text.length : Buffer.byteLength(text, "utf8");
		return this.units >= 0;
	}

	label(): string {
		const limited = this.units < 0 || this.items < 0;
		return `${limited ? ">=" : ""}${this.bytes} bytes`;
	}
}

function systemText(ctx: ExtensionContext): string | undefined {
	const parts = ctx.getSystemPrompt?.();
	if (!Array.isArray(parts)) return undefined;
	const size = new TextBytes();
	for (const part of parts) if (!size.visit(part)) break;
	return size.label();
}

/** Count just the supplied suffix, newest first. Never serialize messages, tool arguments or opaque metadata. */
function turnSample(turn: readonly AgentMessage[] | undefined) {
	if (!Array.isArray(turn)) return undefined;
	const size = new TextBytes();
	let overhead: number | undefined;
	let sawAssistant = false;
	messages: for (let index = turn.length - 1; index >= 0; index--) {
		const message: AgentMessage = turn[index]!;
		if (message.role === "assistant" && !sawAssistant) {
			sawAssistant = true;
			overhead = read(() => count(message.contextSnapshot?.nonMessageTokens));
		}
		const content = "content" in message ? message.content : "summary" in message ? message.summary : undefined;
		if (!size.visit(typeof content === "string" ? content : "")) break;
		if (Array.isArray(content)) {
			for (const part of content) {
				if (!size.visit(part.type === "text" ? part.text : "")) break messages;
			}
		}
	}
	return { text: size.label(), overhead };
}

function capacity(ctx: ExtensionContext) {
	const usage = ctx.getContextUsage?.();
	const used = count(usage?.tokens);
	const window = count(usage?.contextWindow);
	if (used === undefined || !window) return undefined;
	// OMP's estimate can exceed the window. It is not a measurement of the next encoded request.
	const percent = Math.floor(100 * used / window);
	const remaining = Math.max(0, window - used);
	return { percent, label: `${used}/${window} tokens (${percent}%), ${remaining} tokens remaining` };
}

/** One per session. Only fixed labels and numbers survive observation. The caller owns UI and lifecycle. */
export class ContextPressure {
	private last?: string;
	private warned = 0;

	/** Pass the frozen history render's UTF-8 size and only the current turn, not the host transcript. */
	observe(ctx: ExtensionContext, viewBytes?: number, turn?: readonly AgentMessage[]): string | undefined {
		// The main context hook treats an escaped exception as a request refusal.
		return read(() => this.sample(ctx, viewBytes, turn));
	}

	private sample(ctx: ExtensionContext, viewBytes?: number, turn?: readonly AgentMessage[]): string | undefined {
		const kind = read(() => ctx.agent.kind);
		const scope = kind === "sub" ? "child" : kind === "main" ? "main" : "unknown";
		const history = count(viewBytes);
		const current = read(() => turnSample(turn));
		const system = read(() => systemText(ctx));
		const host = read(() => capacity(ctx));
		this.last = [
			`context pressure (${scope}, last sample): host estimate ${host?.label ?? "unknown, remaining unknown"}`,
			`history view ${history === undefined ? "unknown" : `${history} bytes`}`,
			`turn text ${current?.text ?? "unknown"}`,
			`system text ${system ?? "unknown"}${scope === "child" ? " (may include view)" : ""}`,
			`system/tools (prior host estimate) ${current?.overhead === undefined ? "unknown" : `${current.overhead} tokens`}`,
		].join("; ");

		// Warn once per rising band. Missing samples and jitter near a boundary do not rearm it.
		if (!host) return undefined;
		if (host.percent < 70) this.warned = 0;
		const band = host.percent >= 95 ? 95 : host.percent >= 90 ? 90 : host.percent >= 80 ? 80 : 0;
		if (band <= this.warned) return undefined;
		this.warned = band;
		return `OptChat: high ${this.last}. Limit further tool output or finish this turn.`;
	}

	status(): string | undefined {
		return this.last;
	}

	reset(): void {
		this.last = undefined;
		this.warned = 0;
	}
}
