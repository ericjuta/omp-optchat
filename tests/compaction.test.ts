/**
 * Host compaction through the real `createOptChat` hooks on the fake host. OptChat answers a host compaction with a
 * fixed marker summary and never cuts its open turn; a compaction summary the host leaves in its message list is
 * never chat input. Nothing here calls a model.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type SessionEntry, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { createOptChat } from "../src/index.ts";
import { type CutSpan, HOST_COMPACTION_SUMMARY, hostCompactionSummaryInTurn } from "../src/prompts.ts";
import { startCompressorServer } from "./helpers/compressor-server.ts";
import { type FakeHost, type HostMessage, openFakeHost } from "./helpers/fake-host.ts";
import { branchOf, compact, messageEntry, stampOf } from "./helpers/host-compaction.ts";
import { ALL_GATES_OFF, anthropicModel, Harness, messagesOf, SMALL_NODES, talk, until, viewContent } from "./helpers/system1-chat.ts";

const FLAGS = { ...SMALL_NODES, ...ALL_GATES_OFF };

const harness = new Harness();

afterEach(async () => {
  await harness.close();
});

async function open(): Promise<FakeHost> {
  return (await harness.open({ flags: FLAGS })).host;
}

function marker(firstKeptEntryId: string, tokensBefore = 1000): unknown {
  return { compaction: { summary: HOST_COMPACTION_SUMMARY, firstKeptEntryId, tokensBefore } };
}

/** What the host leaves at the head of its message list after a compaction. */
function compactionSummary(host: FakeHost): HostMessage {
  return {
    role: "compactionSummary",
    summary: HOST_COMPACTION_SUMMARY,
    tokensBefore: 10,
    timestamp: stampOf(host.user("compaction clock")),
  } as unknown as HostMessage;
}

async function messageCount(host: FakeHost): Promise<number> {
  const status = (await host.command("status")).at(-1)?.message ?? "";
  const match = /messages: (\d+);/.exec(status);
  if (!match) throw new Error(`no message count in: ${status}`);
  return Number(match[1]);
}

describe("host compaction: the marker summary", () => {
  test("no open turn: the marker compaction keeps the host's cut and token count, with no model call", async () => {
    const host = await open();
    const history = await talk(host, await talk(host, [], "first question"), "second question");
    const result = await compact(host, { dropped: history.slice(0, 2), firstKeptEntryId: "e3", tokensBefore: 4321 }, branchOf(history));
    expect(result).toEqual(marker("e3", 4321));
  });

  test("an open turn the host keeps whole: the host's cut stands", async () => {
    const host = await open();
    const history = await talk(host, await talk(host, [], "first question"), "second question");
    const prompt = host.user("third question");
    await host.context([...history, prompt]);
    const result = await compact(host, { dropped: history.slice(0, 2), firstKeptEntryId: "e3" }, branchOf([...history, prompt]));
    expect(result).toEqual(marker("e3"));
  });
});

describe("host compaction: the open turn is never cut", () => {
  test("an open turn the host would drop, with older messages before it: the cut moves to its first message", async () => {
    const host = await open();
    const history = await talk(host, await talk(host, [], "first question"), "second question");
    const prompt = host.user("third question");
    await host.context([...history, prompt]);
    const reply = host.assistant("reading the file", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    const next = host.assistant("done reading");
    const all = [...history, prompt, reply, result, next];
    const outcome = await compact(
      host,
      { dropped: history, prefix: [prompt, reply, result], firstKeptEntryId: "e8", tokensBefore: 777 },
      branchOf(all),
    );
    expect(outcome).toEqual(marker("e5", 777));
  });

  test("an open turn that began on a custom message: the cut moves to its custom_message entry", async () => {
    const host = await open();
    const history = await talk(host, [], "first question");
    const custom = {
      role: "custom",
      customType: "plain-note",
      content: "a host note",
      display: true,
      attribution: "agent",
      timestamp: stampOf(host.user("custom clock")),
    } as unknown as HostMessage;
    await host.context([...history, custom]);
    const reply = host.assistant("noted the note");
    const entries: SessionEntry[] = [
      ...branchOf(history),
      {
        type: "custom_message",
        id: "c3",
        parentId: null,
        timestamp: new Date(stampOf(custom)).toISOString(),
        customType: "plain-note",
        content: "a host note",
        display: true,
        attribution: "agent",
      },
      messageEntry("e4", reply),
    ];
    const outcome = await compact(host, { dropped: history, prefix: [custom], firstKeptEntryId: "e4" }, entries);
    expect(outcome).toEqual(marker("c3"));
  });

  test("an open turn that began with no new message: the cut moves to the last message before it", async () => {
    const host = await open();
    const history = await talk(host, await talk(host, [], "first question"), "second question");
    // Every message is already logged: the turn opens with nothing new, after the last one.
    await host.context(history);
    const outcome = await compact(host, { dropped: history, firstKeptEntryId: "e5" }, branchOf([...history, host.assistant("later")]));
    expect(outcome).toEqual(marker("e4"));
  });

  test("an anchor the host cannot cut at (a tool result): cancel", async () => {
    const host = await open();
    const prompt = host.user("read the file");
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    const messages = [prompt, reply, result];
    await host.context(messages);
    await host.fire("agent_end", { messages, willContinue: false });
    // The next turn opens with no new message, after the tool result.
    await host.context(messages);
    const outcome = await compact(host, { dropped: messages, firstKeptEntryId: "e4" }, branchOf([...messages, host.assistant("later")]));
    expect(outcome).toEqual({ cancel: true });
  });

  test("an open turn that is the first dropped message: the host's cut stands and the summary points at the turn's first message", async () => {
    const host = await open();
    const prompt = host.user("only question");
    await host.context([prompt]);
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    const all = [prompt, reply, result, host.assistant("done")];
    const outcome = await compact(host, { dropped: [], prefix: [prompt, reply, result], firstKeptEntryId: "e4" }, branchOf(all));
    expect(outcome).toEqual({ compaction: { summary: hostCompactionSummaryInTurn(0), firstKeptEntryId: "e4", tokensBefore: 1000 } });
  });

  test("an open turn whose first host message stores nothing: a later cut inside it still points at the turn's first stored message", async () => {
    const host = await open();
    const history = await talk(host, [], "first question");
    // A host notice that OptChat never logs opens the turn, ahead of the user's prompt.
    const notice = {
      role: "custom",
      customType: "workflow-notice",
      content: "a host notice",
      display: false,
      attribution: "agent",
      timestamp: stampOf(host.user("notice clock")),
    } as unknown as HostMessage;
    const prompt = host.user("run for hours");
    await host.context([...history, notice, prompt]);
    const reply = host.assistant("working", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    const stored = await messageCount(host);
    // An earlier compaction already moved the cut to the notice: nothing older is left to drop.
    const outcome = await compact(
      host,
      { dropped: [], prefix: [notice, prompt, reply, result], firstKeptEntryId: "e9" },
      branchOf([prompt, reply, result, host.assistant("done")]),
    );
    expect(outcome).toEqual({
      compaction: { summary: hostCompactionSummaryInTurn(stored - 1), firstKeptEntryId: "e9", tokensBefore: 1000 },
    });
  });

  test("after a cut inside the open turn, the turn goes on from the summary: no refusal, and a second cut points at the same message", async () => {
    const host = await open();
    const prompt = host.user("only question");
    const view = messagesOf(await host.context([prompt]))[0];
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    const next = host.assistant("reading more", { id: "t2", name: "read", arguments: {} });
    const first = { compaction: { summary: hostCompactionSummaryInTurn(0), firstKeptEntryId: "e4", tokensBefore: 1000 } };
    expect(await compact(host, { dropped: [], prefix: [prompt, reply, result], firstKeptEntryId: "e4" }, branchOf([prompt, reply, result, next]))).toEqual(first);
    // The host applied the cut: its list now starts with the summary, and the turn's first message is gone from it.
    const summary = { ...compactionSummary(host), summary: hostCompactionSummaryInTurn(0) } as unknown as HostMessage;
    const more = host.toolResult("t2", "read", "more text");
    expect(messagesOf(await host.context([summary, next, more]))).toEqual([view, summary, next, more]);
    // The turn grows again and the host cuts it a second time: its first message is in no list any more.
    const later = host.assistant("still reading", { id: "t3", name: "read", arguments: {} });
    const second = await compact(host, { dropped: [summary, next], prefix: [more], firstKeptEntryId: "e7" }, branchOf([prompt, reply, result, next, more, later]));
    expect(second).toEqual({ compaction: { ...first.compaction, firstKeptEntryId: "e7" } });
    const before = await messageCount(host);
    const answer = host.assistant("done");
    await host.fire("agent_end", { messages: [summary, later, answer], willContinue: false });
    // The run's end still logs the turn's unlogged messages, and closes the turn.
    expect(await messageCount(host)).toBeGreaterThan(before);
    const followUp = host.user("next question");
    expect(messagesOf(await host.context([summary, later, answer, followUp])).at(-1)).toBe(followUp);
  });

  test("a turn that began right after a compaction summary: the next compaction replaces that summary, and the turn goes on", async () => {
    const host = await open();
    const history = await talk(host, [], "first question");
    const old = compactionSummary(host);
    // Nothing follows the summary, so the turn opens after it.
    await host.context([old]);
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    const next = host.assistant("reading more", { id: "t2", name: "read", arguments: {} });
    const stored = await messageCount(host);
    await host.fire("message_end", { message: reply });
    await host.fire("message_end", { message: result });
    await host.context([old, reply, result]);
    // The host hands over only what came after its last compaction: the old summary is in no list, and does not stay.
    const branch = [
      ...branchOf(history),
      { type: "compaction", id: "c1", parentId: null, timestamp: new Date(stampOf(old)).toISOString(), summary: HOST_COMPACTION_SUMMARY, firstKeptEntryId: "e2", tokensBefore: 10 } as unknown as SessionEntry,
      messageEntry("k1", reply),
      messageEntry("k2", result),
      messageEntry("k3", next),
    ];
    const outcome = await compact(host, { dropped: [reply, result], firstKeptEntryId: "k3" }, branch);
    const summary = hostCompactionSummaryInTurn(stored, { first: stored, last: stored + 2 });
    expect(outcome).toEqual({ compaction: { summary, firstKeptEntryId: "k3", tokensBefore: 1000 } });
    const more = host.toolResult("t2", "read", "more text");
    const cut = { ...compactionSummary(host), summary } as unknown as HostMessage;
    expect(messagesOf(await host.context([cut, next, more])).slice(1)).toEqual([cut, next, more]);
  });

  test("a turn that the host's list has lost refuses one request, not every later one", async () => {
    const host = await open();
    const prompt = host.user("first question");
    await host.context([prompt]);
    // A list without the turn's first message, and without a summary that stands for it.
    const summary = compactionSummary(host);
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    expect(messagesOf(await host.context([summary, reply]))).toEqual([]);
    const stopped = host.assistant("");
    await host.fire("agent_end", { messages: [summary, reply, stopped], willContinue: false });
    const followUp = host.user("are you there?");
    const sent = messagesOf(await host.context([summary, reply, stopped, followUp]));
    expect(sent.at(-1)).toBe(followUp);
    expect(viewContent(sent)).toContain("first question");
  });

  test("a turn that began after a request which the host shows again: the turn goes on when a later compaction no longer shows it", async () => {
    const host = await open();
    const request = host.user("run for hours");
    await host.context([request]);
    await host.fire("agent_end", { messages: [request], willContinue: false });
    // The request is logged already, so the next run's turn opens after it.
    await host.context([request]);
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    const next = host.assistant("reading more", { id: "t2", name: "read", arguments: {} });
    const stored = await messageCount(host);
    await host.fire("message_end", { message: reply });
    await host.fire("message_end", { message: result });
    const summary = hostCompactionSummaryInTurn(stored, { first: stored, last: stored + 2 });
    const branch = [messageEntry("u1", request), messageEntry("k1", reply), messageEntry("k2", result), messageEntry("k3", next)];
    // An earlier compaction has passed the request, so it is neither handed over nor kept.
    expect(await compact(host, { dropped: [reply, result], firstKeptEntryId: "k3" }, branch))
      .toEqual({ compaction: { summary, firstKeptEntryId: "k3", tokensBefore: 1000 } });
    const cut = { ...compactionSummary(host), summary } as unknown as HostMessage;
    const more = host.toolResult("t2", "read", "more text");
    // The host shows it again behind the summary. It is from before the turn, so only the summary goes on with the steps.
    expect(messagesOf(await host.context([cut, request, next, more])).slice(1)).toEqual([cut, next, more]);
    const later = host.assistant("still reading", { id: "t3", name: "read", arguments: {} });
    expect(await compact(host, { dropped: [next, more], firstKeptEntryId: "k5" }, [...branch, messageEntry("k4", more), messageEntry("k5", later)]))
      .toEqual({ compaction: { summary, firstKeptEntryId: "k5", tokensBefore: 1000 } });
    // A newer request has taken its place.
    const last = host.toolResult("t3", "read", "last text");
    expect(messagesOf(await host.context([cut, later, last])).slice(1)).toEqual([cut, later, last]);
  });

  test("a turn that began on a stopped reply: the host leaves that reply out after a compaction, and the turn goes on", async () => {
    const host = await open();
    const history = await talk(host, [], "first question");
    const stopped = { ...host.assistant("half an ans"), stopReason: "aborted" } as unknown as HostMessage;
    const prompt = host.user("second question");
    const stored = await messageCount(host);
    await host.context([...history, stopped, prompt]);
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    await messageCount(host);
    const summary = hostCompactionSummaryInTurn(stored);
    const branch = branchOf([...history, stopped, prompt, reply]);
    // Its entry is kept.
    expect(await compact(host, { dropped: history, firstKeptEntryId: "e3" }, branch))
      .toEqual({ compaction: { summary, firstKeptEntryId: "e3", tokensBefore: 1000 } });
    // Its entry would be dropped: the cut does not move to it.
    expect(await compact(host, { dropped: [...history, stopped], firstKeptEntryId: "e4" }, branch))
      .toEqual({ compaction: { summary, firstKeptEntryId: "e4", tokensBefore: 1000 } });
    const cut = { ...compactionSummary(host), summary } as unknown as HostMessage;
    expect(messagesOf(await host.context([cut, prompt, reply, result])).slice(1)).toEqual([cut, prompt, reply, result]);
  });

  test("a turn that a later request finds again is not closed by a late run end", async () => {
    const host = await open();
    const prompt = host.user("first question");
    const view = messagesOf(await host.context([prompt]))[0];
    const other = [compactionSummary(host), host.assistant("somebody else's")];
    expect(messagesOf(await host.context(other))).toEqual([]);
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    await host.context([prompt, reply, result]);
    await host.fire("agent_end", { messages: other, willContinue: false });
    expect(messagesOf(await host.context([prompt, reply, result]))).toEqual([view, prompt, reply, result]);
  });

  test("the end of an earlier run does not close a turn that no request has missed", async () => {
    const host = await open();
    const history = await talk(host, [], "first question");
    const prompt = host.user("second question");
    const view = messagesOf(await host.context([...history, prompt]))[0];
    await host.fire("agent_end", { messages: history, willContinue: false });
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    expect(messagesOf(await host.context([...history, prompt, reply, result]))).toEqual([view, prompt, reply, result]);
  });

  test("an anchor that is itself a compaction summary: cancel", async () => {
    const host = await open();
    const history = await talk(host, [], "first question");
    const summary = compactionSummary(host);
    // Nothing follows the summary, so the turn opens after it.
    await host.context([summary]);
    const outcome = await compact(host, { dropped: [history[0]!, summary], firstKeptEntryId: "e9" }, branchOf([...history, host.assistant("later")]));
    expect(outcome).toEqual({ cancel: true });
  });

  test("an OptChat that is not ready cancels", async () => {
    const host = await open();
    const history = await talk(host, [], "first question");
    await host.shutdown();
    const outcome = await compact(host, { dropped: history, firstKeptEntryId: "e3" }, branchOf(history));
    expect(outcome).toEqual({ cancel: true });
  });
});

describe("host compaction: an in-turn cut names the cut steps", () => {
  /** One tool step, durable as the host delivers it: the reply's text, its call and the result are three entries. */
  async function step(host: FakeHost, id: string): Promise<HostMessage[]> {
    const pair = [host.assistant(`reading ${id}`, { id, name: "read", arguments: {} }), host.toolResult(id, "read", `text of ${id}`)];
    for (const message of pair) await host.fire("message_end", { message });
    return pair;
  }

  /** Cuts `manager`'s branch before `firstKept`, the way the host's rollover does, and returns the summary OptChat gave. */
  async function rollover(host: FakeHost, manager: SessionManager, firstKept: string): Promise<string> {
    const branch = manager.getBranch();
    const from = branch.findLastIndex((entry) => entry.type === "compaction") + 1;
    const dropped = branch.slice(from, branch.findIndex((entry) => entry.id === firstKept));
    const answer = (await compact(
      host,
      { dropped: [], prefix: dropped.flatMap((entry) => (entry.type === "message" ? [entry.message as HostMessage] : [])), firstKeptEntryId: firstKept },
      branch,
    )) as { compaction: { summary: string; firstKeptEntryId: string } };
    expect(answer.compaction.firstKeptEntryId).toBe(firstKept);
    manager.appendCompaction(answer.compaction.summary, undefined, firstKept, 1000, { details: { kind: "experimental-context-rollover", version: 1 } });
    return answer.compaction.summary;
  }

  const append = (manager: SessionManager, messages: readonly HostMessage[]): string[] =>
    messages.map((message) => manager.appendMessage(message as Parameters<SessionManager["appendMessage"]>[0]));
  const listOf = (manager: SessionManager): HostMessage[] => manager.buildSessionContext().messages as HostMessage[];

  test("the wording: exact text, one step, and a bounded length for large ids", () => {
    const text = (id: number, span?: CutSpan): string =>
      hostCompactionSummaryInTurn(id, span).slice(HOST_COMPACTION_SUMMARY.length + 1);
    expect(text(12, { first: 13, last: 57 })).toBe(
      "The current turn was also cut: it began at message 12, and its steps in messages 13 to 57 are in the log: do not repeat a step that succeeded. " +
        "A step whose result is an error or was skipped is not done, and user messages among them still apply. " +
        "Read message 12 with zoom(12, 1) before continuing. zoom(id, 1) opens any cut message; the last is zoom(57, 1).",
    );
    expect(text(12, { first: 13, last: 13 })).toContain("its step in message 13 is in the log: do not repeat a step that succeeded.");
    expect(text(12, { first: 13, last: 13, userOnly: true })).toBe(
      "The current turn was also cut: it began at message 12, and its later user message 13 is in the log and still applies. " +
        "Read message 12 with zoom(12, 1) and message 13 with zoom(13, 1) before continuing.",
    );
    expect(text(12, { first: 13, last: 15, userOnly: true })).toBe(
      "The current turn was also cut: it began at message 12, and its later user messages from 13 to 15 are in the log and still apply. " +
        "Read message 12 with zoom(12, 1) and each of those with zoom(id, 1) before continuing.",
    );
    expect(text(12)).toBe(
      "The current turn was also cut: it began at message 12, and its earlier steps are in the log. Read message 12 with zoom(12, 1) before continuing.",
    );
    expect(text(1_234_567, { first: 1_234_568, last: 1_299_999 }).length).toBeLessThan(400);
  });

  test("a rollover shows the request again: the summary follows it, later requests only append, and a second cut covers both", async () => {
    const host = await open();
    const manager = SessionManager.inMemory();
    const request = host.user("read all files");
    append(manager, [request]);
    const view = messagesOf(await host.context(listOf(manager)))[0];
    append(manager, await step(host, "t1"));
    const second = await step(host, "t2");
    const [kept] = append(manager, second);
    const summary = await rollover(host, manager, kept!);
    // Message 0 is the request; the first step's text, call and result are 1 to 3.
    expect(summary).toBe(hostCompactionSummaryInTurn(0, { first: 1, last: 3 }));
    // The host's own rebuild: the summary, the request it shows again, then the kept step.
    const list = listOf(manager);
    expect(list.map((message) => message.role)).toEqual(["compactionSummary", "user", "assistant", "toolResult"]);
    const sent = messagesOf(await host.context(list));
    expect(sent).toEqual([view, list[1], list[0], ...second]);

    // The next request repeats the sent one byte for byte and only appends to it.
    const third = await step(host, "t3");
    const [keptLater] = append(manager, third);
    const later = messagesOf(await host.context(listOf(manager)));
    expect(JSON.stringify(later.slice(0, sent.length))).toBe(JSON.stringify(sent));
    expect(later.slice(sent.length)).toEqual(third);

    const again = await rollover(host, manager, keptLater!);
    expect(again).toBe(hostCompactionSummaryInTurn(0, { first: 1, last: 6 }));
    const after = messagesOf(await host.context(listOf(manager)));
    expect(after.map((message) => (message as HostMessage).role)).toEqual(["user", "user", "compactionSummary", "assistant", "toolResult"]);
    expect(JSON.stringify(after)).toContain(again);
    expect(JSON.stringify(after)).not.toContain(summary);
    expect(host.aborts).toBe(0);
  });

  test("only the request was cut: no step is named", async () => {
    const host = await open();
    const request = host.user("read all files");
    await host.context([request]);
    const work = await step(host, "t1");
    const outcome = await compact(host, { dropped: [], prefix: [request], firstKeptEntryId: "e2" }, branchOf([request, ...work]));
    expect(outcome).toEqual({ compaction: { summary: hostCompactionSummaryInTurn(0), firstKeptEntryId: "e2", tokensBefore: 1000 } });
  });

  test("a stopped reply, and a step that is not on the host's branch, do not extend the range", async () => {
    const host = await open();
    const request = host.user("read all files");
    await host.context([request]);
    const done = await step(host, "t1");
    // Logged, then taken off the branch by a retry.
    const abandoned = await step(host, "t2");
    const stopped = { ...host.assistant("half an ans"), stopReason: "error" } as unknown as HostMessage;
    await host.fire("message_end", { message: stopped });
    const next = await step(host, "t3");
    const prefix = [request, ...done, stopped];
    const outcome = await compact(host, { dropped: [], prefix, firstKeptEntryId: "e5" }, branchOf([...prefix, ...next]));
    expect(abandoned).toHaveLength(2);
    expect(outcome).toEqual({
      compaction: { summary: hostCompactionSummaryInTurn(0, { first: 1, last: 3 }), firstKeptEntryId: "e5", tokensBefore: 1000 },
    });
  });

  test("a skipped result and the user's steering lie inside the range: the summary calls neither done, and both can be opened", async () => {
    const host = await open();
    const request = host.user("edit all files");
    await host.context([request]);
    const done = await step(host, "t1");
    // The user's message interrupts the second call: the host answers that call with an error result.
    const skipped = [
      host.assistant("editing", { id: "t2", name: "edit", arguments: {} }),
      { ...host.toolResult("t2", "edit", "Skipped due to queued user message."), isError: true } as HostMessage,
      host.user("leave the tests alone"),
    ];
    for (const message of skipped) await host.fire("message_end", { message });
    const more = await step(host, "t3");
    const next = await step(host, "t4");
    const prefix = [request, ...done, ...skipped, ...more];
    const outcome = await compact(host, { dropped: [], prefix, firstKeptEntryId: "e9" }, branchOf([...prefix, ...next]));
    const { summary } = (outcome as { compaction: { summary: string } }).compaction;
    // 1 to 3 is the first step, 4 to 6 the skipped one, 7 the user's message and 8 to 10 the last cut step.
    expect(summary).toBe(hostCompactionSummaryInTurn(0, { first: 1, last: 10 }));
    expect(summary).not.toContain("already done");
    expect(summary).toContain("A step whose result is an error or was skipped is not done, and user messages among them still apply.");
    expect(await host.callTool("zoom", { id: 6, n: 1 })).toContain("Skipped due to queued user message.");
    expect(await host.callTool("zoom", { id: 7, n: 1 })).toContain("leave the tests alone");
  });

  test("the user's steering is the last cut message: the range ends at it, not at the last step", async () => {
    const host = await open();
    const request = host.user("edit all files");
    await host.context([request]);
    const done = await step(host, "t1");
    const steering = host.user("leave the tests alone");
    await host.fire("message_end", { message: steering });
    const next = await step(host, "t2");
    const prefix = [request, ...done, steering];
    const outcome = await compact(host, { dropped: [], prefix, firstKeptEntryId: "e5" }, branchOf([...prefix, ...next]));
    // 1 to 3 is the step and 4 the steering message.
    expect(outcome).toEqual({
      compaction: { summary: hostCompactionSummaryInTurn(0, { first: 1, last: 4 }), firstKeptEntryId: "e5", tokensBefore: 1000 },
    });
    expect(await host.callTool("zoom", { id: 4, n: 1 })).toContain("leave the tests alone");
  });

  test("the user's steering is the only cut message after the request: it is named, no step is claimed, and the turn goes on from the summary", async () => {
    const host = await open();
    const request = host.user("edit all files");
    const view = messagesOf(await host.context([request]))[0];
    const steering = host.user("leave the tests alone");
    await host.fire("message_end", { message: steering });
    const next = await step(host, "t1");
    const branch = branchOf([request, steering, ...next]);
    const outcome = await compact(host, { dropped: [], prefix: [request, steering], firstKeptEntryId: "e3" }, branch);
    const { summary } = (outcome as { compaction: { summary: string } }).compaction;
    expect(summary).toBe(hostCompactionSummaryInTurn(0, { first: 1, last: 1, userOnly: true }));
    expect(summary).not.toContain("step");
    expect(await host.callTool("zoom", { id: 1, n: 1 })).toContain("leave the tests alone");
    const cut = { ...compactionSummary(host), summary } as unknown as HostMessage;
    expect(messagesOf(await host.context([cut, ...next]))).toEqual([view, cut, ...next]);
  });

  test("after a fork, a copied summary of the old turn is not sent, and the new turn names only its own messages", async () => {
    const host = await open();
    const request = host.user("read all files");
    await host.context([request]);
    // The fork does not wait for these entries: they can be stored between those of the new turn.
    const copied = await step(host, "t1");
    const old = { ...compactionSummary(host), summary: hostCompactionSummaryInTurn(0, { first: 1, last: 3 }) } as unknown as HostMessage;
    await host.fire("session_branch");
    const forked = host.user("only the tests");
    expect(messagesOf(await host.context([old, forked])).slice(1)).toEqual([forked]);
    const work = await step(host, "t2");
    const next = await step(host, "t3");
    const branch = branchOf([request, ...copied, forked, ...work, ...next]);
    const outcome = await compact(host, { dropped: [], prefix: [forked, ...work], firstKeptEntryId: "e7" }, branch);
    const { summary } = (outcome as { compaction: { summary: string } }).compaction;
    const [began, first, last] = /began at message (\d+), and its steps in messages (\d+) to (\d+) are/.exec(summary)!.slice(1).map(Number);
    expect(await host.callTool("zoom", { id: began, n: 1 })).toContain("only the tests");
    expect(await host.callTool("zoom", { id: first, n: 1 })).toContain("reading t2");
    expect(await host.callTool("zoom", { id: last, n: 1 })).toContain("text of t2");
    // Both summaries in one list: the new turn goes on from its own.
    const own = { ...compactionSummary(host), summary } as unknown as HostMessage;
    expect(messagesOf(await host.context([old, own, ...next])).slice(1)).toEqual([own, ...next]);
  });

  test("cut steps that are not summarized yet: the summary names them at once, and zoom(id, 1) opens them", async () => {
    const admitted = Promise.withResolvers<boolean>();
    let asked = 0;
    const compressor = await startCompressorServer([]);
    harness.servers.push(compressor);
    const host = await openFakeHost(
      createOptChat({
        admitCompressorCall: () => {
          asked++;
          return admitted.promise;
        },
      }),
      { flags: FLAGS, model: compressor.model, mainModel: anthropicModel(), apiKey: "fixture-key" },
    );
    harness.hosts.push(host);
    try {
      const request = host.user("read all files");
      await host.context([request]);
      const reply = host.assistant("", { id: "t1", name: "read", arguments: {} });
      const result = host.toolResult("t1", "read", "long text ".repeat(100));
      for (const message of [reply, result]) await host.fire("message_end", { message });
      const next = await step(host, "t2");
      const prefix = [request, reply, result];
      const outcome = await compact(host, { dropped: [], prefix, firstKeptEntryId: "e4" }, branchOf([...prefix, ...next]));
      expect(outcome).toEqual({
        compaction: { summary: hostCompactionSummaryInTurn(0, { first: 1, last: 2 }), firstKeptEntryId: "e4", tokensBefore: 1000 },
      });
      await until(() => asked > 0, "the compressor to be asked for the long result");
      await expect(host.callTool("zoom", { id: 2, n: 2 })).rejects.toThrow("not summarized yet");
      expect(await host.callTool("zoom", { id: 2, n: 1 })).toContain("long text long text");
    } finally {
      admitted.resolve(false);
    }
  });
});

describe("host compaction: a leftover summary is never chat input", () => {
  test("[summary, new prompt]: the model gets the view and the new turn without the summary, and no entry is logged for it", async () => {
    const host = await open();
    const history = await talk(host, [], "first question");
    const before = await messageCount(host);
    expect(before).toBe(history.length);
    const summary = compactionSummary(host);
    const prompt = host.user("second question");
    const sent = messagesOf(await host.context([summary, prompt]));
    expect(sent).toHaveLength(2);
    expect(viewContent(sent)).not.toContain(HOST_COMPACTION_SUMMARY);
    expect(sent[1]).toBe(prompt);
    expect(JSON.stringify(sent)).not.toContain(HOST_COMPACTION_SUMMARY);
    // The same turn's next request, with a tool loop under way.
    const reply = host.assistant("reading", { id: "t1", name: "read", arguments: {} });
    const result = host.toolResult("t1", "read", "file text");
    const loop = messagesOf(await host.context([summary, prompt, reply, result]));
    expect(loop).toEqual([sent[0], prompt, reply, result]);
    const answer = host.assistant("done");
    await host.fire("agent_end", { messages: [summary, prompt, reply, result, answer], willContinue: false });
    // The prompt, the reply (its text and its tool call are two entries), the tool result and the answer are logged;
    // the summary is not.
    expect(await messageCount(host)).toBe(before + 5);
    expect(await host.callTool("chat_search", { text: "OptChat keeps this session" })).not.toContain("OptChat keeps this session's earlier");
  });

  test("[summary, kept messages, new prompt]: the kept messages are in the view, not sent again", async () => {
    const host = await open();
    const history = await talk(host, await talk(host, [], "first question"), "second question");
    const summary = compactionSummary(host);
    const prompt = host.user("third question");
    const sent = messagesOf(await host.context([summary, ...history.slice(2), prompt]));
    expect(sent).toHaveLength(2);
    // The kept message (id 2) is represented by a view line covering it, whether word for word or summarized.
    const view = viewContent(sent);
    const coversKept = [...view.matchAll(/(?:^|\\n)(\d+)\+(\d+)\|/g)].some((match) => {
      const id = Number(match[1]);
      return id <= 2 && 2 < id + Number(match[2]);
    });
    expect(coversKept).toBe(true);
    expect(sent[1]).toBe(prompt);
    expect(JSON.stringify(sent)).not.toContain(HOST_COMPACTION_SUMMARY);
  });
});
