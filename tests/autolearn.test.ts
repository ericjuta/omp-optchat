import { afterEach, expect, test } from "bun:test";
import type { FakeHost } from "./helpers/fake-host.ts";
import { branchOf, stampOf } from "./helpers/host-compaction.ts";
import { ALL_GATES_OFF, Harness, messagesOf, talk, viewContent } from "./helpers/system1-chat.ts";

const harness = new Harness();
afterEach(() => harness.close());

function nudge(host: FakeHost) {
  return {
    role: "custom" as const, customType: "autolearn-nudge", content: "private capture", display: false,
    attribution: "agent" as const, timestamp: stampOf(host.user("clock")),
  };
}

test("Auto-Learn's private snapshot and tool loop leave the next main prompt usable", async () => {
  const { host } = await harness.open({ flags: ALL_GATES_OFF });
  const history = await talk(host, [], "first request");
  host.ctx.sessionManager.getBranch = () => branchOf(history);
  const snapshot = [...history, nudge(host)];
  const capture = await host.context(snapshot);
  const call = host.assistant("private step", { id: "private", name: "manage_skill", arguments: {} });
  const result = host.toolResult("private", "manage_skill", "private result");
  const continuation = await host.context([...snapshot, call, result]);
  // OMP calls the context hook, but never sends an agent_end for this private agent.
  const next = host.user("follow-up");
  const response = await host.context([...history, next]);
  expect(host.aborts).toBe(0);
  expect(capture).toBeUndefined();
  expect(continuation).toBeUndefined();
  const messages = messagesOf(response);
  expect(messages.slice(1)).toEqual([next]);
  expect(viewContent(messages)).toContain("first request");
  expect(viewContent(messages)).not.toContain("private");
});

test("a private capture can finish while a new main turn is open", async () => {
  const { host } = await harness.open({ flags: ALL_GATES_OFF });
  const history = await talk(host, [], "first");
  const snapshot = [...history, nudge(host)];
  const main = [...history, host.user("next")];
  const original = await host.context(main);
  expect(await host.context(snapshot)).toBeUndefined();
  expect(await host.context(main)).toEqual(original);
  expect(host.aborts).toBe(0);
});

test("a persisted custom_message is not a private capture", async () => {
  const { host } = await harness.open({ flags: ALL_GATES_OFF });
  const message = nudge(host);
  host.ctx.sessionManager.getBranch = () => [{
    type: "custom_message", id: "m", parentId: null, timestamp: new Date(message.timestamp).toISOString(),
    customType: message.customType, content: message.content, display: false, attribution: "agent",
  }];
  expect(messagesOf(await host.context([message])).at(-1)).toEqual(message);
});

test.each(["user", "visible", "report", "mixed", "preceding"])("%s input is not a private capture", async (kind) => {
  const { host } = await harness.open({ flags: ALL_GATES_OFF });
  const message = nudge(host);
  const input = kind === "user" ? [{ ...message, attribution: "user" as const }]
    : kind === "visible" ? [{ ...message, display: true }]
    : kind === "report" ? [{ ...message, customType: "async-result" }]
    : kind === "preceding" ? [host.user("real user input"), message]
    : [message, host.user("real user input")];
  expect(messagesOf(await host.context(input)).slice(1)).toEqual(input);
});
