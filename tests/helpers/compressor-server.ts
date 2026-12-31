/**
 * A loopback OpenAI Chat Completions server for the compressor. Every request is recorded and answered with
 * the same short summary, so built nodes depend only on the tree shape, never on the request text. The
 * pi-ai transport is real: the compressor's model points here and nothing leaves the machine.
 */
import type { Model } from "@oh-my-pi/pi-ai";

export const SUMMARY = "summary";

export interface CompressorServer {
  /** Model to pass as the compressor (`ctx.models.resolve`). */
  readonly model: Model<"openai-completions">;
  /** Every compaction request body, in arrival order. */
  readonly bodies: Array<Record<string, unknown>>;
  stop(): Promise<void>;
}

const SSE_HEADERS = { "content-type": "text/event-stream" };

function reply(model: string, text: string): Response {
  const id = "chatcmpl-optchat-compressor";
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const usage = { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 };
  const body = [
    chunk({ role: "assistant" }),
    chunk({ content: text }),
    chunk({}, "stop"),
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [], usage })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(body, { headers: SSE_HEADERS });
}

/**
 * Answers pair merges with `SUMMARY` and refuses every deeper merge (an empty reply fails that compaction),
 * so a chat's view keeps its merged pair lines however fast the compressor answers.
 */
export function pairOnly(body: Record<string, unknown>): string {
  const merge = /merge lines \d+\+(\d+) and/.exec(JSON.stringify(body));
  return merge !== null && Number(merge[1]) > 1 ? "" : SUMMARY;
}

/** `replies` scripts the first requests in arrival order. Later requests get `fallback(body)`, by default `SUMMARY`. */
export async function startCompressorServer(
  replies: readonly (string | Response)[] = [],
  fallback: (body: Record<string, unknown>) => string | Response | Promise<string> = () => SUMMARY,
): Promise<CompressorServer> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return new Response("unexpected request", { status: 404 });
      }
      const body = (await request.json()) as Record<string, unknown>;
      bodies.push(body);
      const scripted = replies[bodies.length - 1] ?? await fallback(body);
      return typeof scripted === "string" ? reply(String(body.model), scripted) : scripted;
    },
  });
  const model: Model<"openai-completions"> = {
    id: "compressor",
    name: "Compressor",
    api: "openai-completions",
    provider: "fake",
    // OMP 19's transport reads `identity.class`; a model from `buildModel` always has it.
    identity: { class: "unknown" },
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    reasoning: false,
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 1_024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as Model<"openai-completions">;
  return {
    model,
    bodies,
    async stop() {
      await server.stop(true);
    },
  };
}
