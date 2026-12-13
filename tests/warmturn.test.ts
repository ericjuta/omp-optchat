import { expect, test } from "bun:test";
import { SYSTEM_BLOCK } from "../src/index.ts";
import { isRecord } from "../src/type-guards.ts";
import { ALL_GATES_OFF, Harness, messagesOf } from "./helpers/system1-chat.ts";

function blocks(context: unknown): string[] {
  const first = messagesOf(context)[0];
  if (!isRecord(first) || !Array.isArray(first.content)) throw new Error("expected a view");
  return first.content.map((part: unknown) => {
    if (!isRecord(part) || typeof part.text !== "string") throw new Error("expected a text block");
    return part.text;
  });
}

test("returning user retains every complete Responses block when only appending", async () => {
  const harness = new Harness();
  try {
    const { host } = await harness.open({ flags: { ...ALL_GATES_OFF, "optchat-node-bytes": "8192" } });
    host.ctx.model = undefined;
    // Model-independent fixed cuts. Keep the host instruction out of the view as on a normal user turn.
    host.ctx.getSystemPrompt = () => [SYSTEM_BLOCK];
    const seed = Array.from({ length: 14 }, (_, n) => host.user(`${n}: ${"a".repeat(7600)}é`));
    await host.context(seed);
    const warm = [...seed, host.assistant("ready")];
    await host.fire("agent_end", { messages: warm, willContinue: false });
    const turn = [...warm, host.user("first question")];
    const before = blocks(await host.context(turn));
    const done = [...turn, host.assistant("first answer")];
    await host.fire("agent_end", { messages: done, willContinue: false });
    const after = blocks(await host.context([...done, host.user("second question")]));
    const prior = before.join("");
    expect(prior.startsWith("<chat>\n") && prior.endsWith("</chat>")).toBe(true);
    expect(before.length).toBe(4);
    expect(before.findIndex((block, i) => block !== after[i])).toBe(3);
    const body = prior.slice(0, -"</chat>".length);
    expect(after.join("").startsWith(body + "15+1|user: first question\n16+1|talk: first answer\n</chat>")).toBe(true);
    expect(Buffer.byteLength(body)).toBe(106_656);
  } finally {
    await harness.close();
  }
}, 30_000);
