import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Answer } from "@oh-my-pi/pi-ai";
import { isRecord } from "../src/type-guards.ts";
import type { HostMessage } from "./helpers/fake-host.ts";
import { pairOnly } from "./helpers/compressor-server.ts";
import { choice, fakeJudge, noul, sessionFallbackJudge, type FakeJudge } from "./helpers/fake-judge.ts";
import {
  Harness,
  FIRST_MERGED_LINE,
  RULE_ADDED,
  RULE_TEXT,
  SEED_TEXTS,
  SMALL_NODES,
  encodeMainRequest,
  hasNotice,
  messagesOf,
  routedJudge,
  talk,
  viewContent,
  until,
} from "./helpers/system1-chat.ts";

let harness: Harness;

afterEach(async () => {
  await harness?.close();
});

const isPrefetchJudgment = (questions: string[]): boolean => questions.some((key) => /^\d+\+\d+$/.test(key));

describe("prefetch through OptChat", () => {
  test("a merged line the judge picks reaches the provider request after the view and the rules, with its children", async () => {
    harness = new Harness();
    const { host, judge } = await harness.open({
      flags: SMALL_NODES,
      routes: { ruleWhen: "French", prefetch: [FIRST_MERGED_LINE] },
      // Keep the merged pair lines in the view however fast the compressor answers.
      compressorFallback: pairOnly,
    });
    let transcript = await talk(host, [], RULE_TEXT);
    await until(() => hasNotice(host, RULE_ADDED), "rule r1");
    for (const text of SEED_TEXTS) transcript = await talk(host, transcript, text);

    const request = await encodeMainRequest(host, transcript, "book the table for two");
    const body = JSON.stringify(request.messages);
    const view = body.indexOf("<chat>");
    const rules = body.indexOf("<rules>");
    const prefetch = body.indexOf("<prefetch>");

    // Preconditions: the line was actually merged and judged, so the block is not vacuous.
    // Prefetch runs on every turn with a merged line, so the last judgment of that line is this turn's.
    const judged = judge.requests.filter((r) => Object.keys(r.questions).includes(FIRST_MERGED_LINE));
    expect(judged.length).toBeGreaterThan(0);
    expect(judged.at(-1)!.state).toMatchObject({ message: "book the table for two" });

    expect(view).toBeGreaterThanOrEqual(0);
    expect(rules).toBeGreaterThan(view);
    expect(prefetch).toBeGreaterThan(rules);
    // The block sits between the view and the message it was zoomed for, never after that message.
    expect(prefetch).toBeLessThan(body.indexOf("book the table for two"));
    // The picked line 0+2 zooms to its two children, one per message; another merged line is not zoomed.
    const block = body.slice(prefetch, body.indexOf("</prefetch>", prefetch));
    expect(block).toContain("0+1|user: From now on always reply in French.");
    expect(block).toContain("1+1|talk: noted");
    expect(block).not.toContain("morning coffee for two");

    // Blocks are counted where they are built: one per request that carries one, with their bytes.
    const status = (await host.command("status")).map((notice) => notice.message).join("\n");
    expect(status).toMatch(/prefetch counts: [1-9]\d* judge calls, 0 failures, [1-9]\d* blocks, [1-9]\d* bytes/);
  });

  test("the gate-bytes row measures the view, the rules and the prefetch block as sent", async () => {
    harness = new Harness();
    const { host } = await harness.open({
      flags: SMALL_NODES,
      routes: { ruleWhen: "French", prefetch: [FIRST_MERGED_LINE] },
      compressorFallback: pairOnly,
    });
    let transcript = await talk(host, [], RULE_TEXT);
    await until(() => hasNotice(host, RULE_ADDED), "rule r1");
    for (const text of SEED_TEXTS) transcript = await talk(host, transcript, text);

    const request = await encodeMainRequest(host, transcript, "book the table for two");
    const textOf = (message: unknown): string => {
      const content = isRecord(message) ? message.content : undefined;
      if (typeof content === "string") return content;
      return Array.isArray(content)
        ? content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("")
        : "";
    };
    const texts = request.messages.map(textOf);
    const size = (text: string | undefined): number => Buffer.byteLength(text ?? "", "utf8");
    const rows = readFileSync(join(host.directory, "metrics.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { type?: string }).filter((row) => row.type === "gate-bytes");
    // The last assembly is this request's: nothing was sent after it.
    const row = rows.at(-1) as { viewBytes?: number; rules?: number; ruleBytes?: number; prefetchBytes?: number } | undefined;

    expect(row).toBeDefined();
    // The row measures what OptChat assembled; the host may append its own reminder to the view afterwards.
    expect(row!.viewBytes).toBeGreaterThan(0);
    expect(row!.viewBytes).toBeLessThanOrEqual(size(texts[0]));
    expect(row!.rules).toBe(texts.filter((text) => text.includes("<rules>")).length);
    expect(row!.ruleBytes).toBe(size(texts.find((text) => text.includes("<rules>"))));
    // Preconditions: this chat has both blocks, so the row is not vacuous.
    expect(row!.ruleBytes).toBeGreaterThan(0);
    expect(row!.prefetchBytes).toBeGreaterThan(0);
    expect(row!.prefetchBytes).toBe(size(texts.find((text) => text.includes("<prefetch>"))));

    // A host may assemble one request more than once; the same turn with the same sizes is still one row, so a
    // reader summing rows counts a turn once.
    const assembled = (): number => readFileSync(join(host.directory, "metrics.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { type?: string }).filter((each) => each.type === "gate-bytes").length;
    const before = assembled();
    const prompt = host.user("book the table for two");
    await host.context([...transcript, prompt]);
    await host.context([...transcript, prompt]);
    expect(assembled()).toBe(before);
  });

  test("with no merged view line the judge is never asked for prefetch and no block is sent", async () => {
    harness = new Harness();
    const { host, judge } = await harness.open({ routes: { prefetch: [FIRST_MERGED_LINE] } });
    let transcript = await talk(host, [], "morning coffee for two");
    transcript = await talk(host, transcript, "tea for the team");

    const request = await encodeMainRequest(host, transcript, "book a room");
    expect(JSON.stringify(request.messages)).not.toContain("<prefetch>");
    const prefetchJudgments = judge.requests.filter((r) => isPrefetchJudgment(Object.keys(r.questions)));
    expect(prefetchJudgments).toHaveLength(0);
  });
});

describe("value hint composition through OptChat", () => {
  // A decision whose text is long enough that every message is compacted, so each leaf asks for a hint.
  const LONG = (n: number): string => `decision ${n}: keep Postgres for the ledger. ${"the reason is durability. ".repeat(24)}`;
  const LONG_MESSAGES = [LONG(1), LONG(2), LONG(3)];

  async function longChat(flags: Record<string, string | boolean>) {
    // The test runs two chats; close the first host before the second replaces the harness.
    await harness?.close();
    harness = new Harness();
    const { host, judge, compressor } = await harness.open({
      flags,
      routes: { value: { label: "decision", importance: 1.8 } },
    });
    let transcript: HostMessage[] = [];
    for (const text of LONG_MESSAGES) transcript = await talk(host, transcript, text);
    const next = messagesOf(await host.context([...transcript, host.user("next")]));
    // The gate line in status differs by design between the runs; the tree line must not.
    const treeLine = (await host.command("status")).flatMap((n) => n.message.split("\n")).find((line) => line.includes("tree nodes"));
    return { view: viewContent(next), status: treeLine, judge, compressor };
  }

  test("the hint reaches the compressor input, and the built nodes match a run without the hint", async () => {
    const withHint = await longChat({});
    const withoutHint = await longChat({ "no-optchat-value-score": true });

    const hint = "This record is a decision; keep the choice and its reason. Its importance is high.";
    expect(withHint.judge.requests.some((r) => Object.keys(r.questions).includes("label"))).toBe(true);
    expect(JSON.stringify(withHint.compressor.bodies)).toContain(hint);

    // The hint never changes what is built or when: same view structure, same status, same compressor calls.
    expect(JSON.stringify(withoutHint.compressor.bodies)).not.toContain("Its importance");
    expect(withHint.compressor.bodies).toHaveLength(withoutHint.compressor.bodies.length);
    expect(withHint.view).toBe(withoutHint.view);
    expect(withHint.status).toBe(withoutHint.status);
    expect(withHint.status).toMatch(/tree nodes: [1-9]/);
  });
});

describe("chat_recall through OptChat", () => {
  // Short enough that its pair (`user: … talk: noted`) fits a 64-byte view line, so the pair is a merged line.
  const PLANTED = "staging db password: vault item 7731";
  const QUESTION = "which vault item holds the staging db password";
  // Eight 64-byte nodes: the planted message's pair is a merged line, so reaching the message takes the scan.
  const TEXTS = ["morning coffee for two", "tea for the team", PLANTED, "send the invoice", "weather in Lisbon", "ship the release", "lunch on friday", "review the draft"];

  /**
   * Scores a line or message high when its text holds the planted message: the merged line covering it, then the
   * message itself once the scan reaches it; a pick, if one is asked, favours the message that holds it. Other
   * judgments (rules, value) go to the routed judge. With `failure`, every recall request throws that message.
   */
  function recallJudge(failure?: string): FakeJudge {
    const base = routedJudge();
    return fakeJudge(async (request, signal) => {
      const state = request.state as { question?: string; lines?: Record<string, string> };
      const lines = state.lines;
      if (state.question === undefined || lines === undefined) return (await base.judge(request, { signal })).answers;
      if (failure !== undefined) throw new Error(failure);
      const holds = (key: string): boolean => lines[key]?.includes(PLANTED) ?? false;
      return Object.fromEntries(
        Object.entries(request.questions).map(([key, question]): [string, Answer] => {
          if (question.type !== "choice") return [key, noul(holds(key) ? 0.9 : 0)];
          const options = Object.keys(question.criteria);
          return [key, choice(options.find(holds) ?? options[0]!, Object.fromEntries(options.map((id) => [id, holds(id) ? 1 : 0])))];
        }),
      );
    });
  }

  test("chat_recall returns the planted message's id, as chat_search finds it, and its original text", async () => {
    harness = new Harness();
    // Raw-log seeds are off, so the only way to the planted message is the scan under the merged line that covers it.
    const { host, judge } = await harness.open({ flags: { ...SMALL_NODES, "optchat-recall-seeds": "0" }, judge: recallJudge(), compressorFallback: pairOnly });
    let transcript: HostMessage[] = [];
    for (const text of TEXTS) transcript = await talk(host, transcript, text);

    const search = await host.callTool("chat_search", { text: "vault item" });
    const ids = [...search.matchAll(/^(\d+)\|/gm)].map((match) => Number(match[1]));
    expect(ids).toHaveLength(1);
    const [planted] = ids;

    const answer = await host.callTool("chat_recall", { question: QUESTION });
    expect(answer).not.toContain("recall failed");
    expect(answer).toContain(`message ${planted}:`);
    expect(answer).toContain(PLANTED);
    // The path ends at the planted message itself, a single-message line, under the merged line that covers it.
    expect(answer).toContain(`${planted}+1|user: ${PLANTED}`);
    const steps = [...answer.matchAll(/^(\d+)\+(\d+)\|/gm)].map((match) => ({ id: Number(match[1]), n: Number(match[2]) }));
    expect(steps.at(-1)).toEqual({ id: planted!, n: 1 });
    const covering = steps.at(-2);
    expect(covering!.n).toBeGreaterThan(1);
    expect(covering!.id <= planted! && planted! < covering!.id + covering!.n).toBe(true);
    // The judge scored the message itself, which only the scan under the covering line asks for.
    expect(judge.requests.some((request) => Object.keys(request.questions).includes(`${planted}+1`))).toBe(true);
  });

  test("chat_recall is registered by default, and not under no-optchat-recall; chat_search is registered either way", async () => {
    harness = new Harness();
    const on = await harness.open({ flags: SMALL_NODES });
    expect([...on.host.tools.keys()]).toEqual(expect.arrayContaining(["chat_recall", "chat_search"]));

    const off = await harness.open({ flags: { ...SMALL_NODES, "no-optchat-recall": true } });
    expect(off.host.tools.has("chat_recall")).toBe(false);
    expect(off.host.tools.has("chat_search")).toBe(true);
  });

  test("on the session-model fallback, chat_recall says it is inactive and the judge sees no recall request", async () => {
    harness = new Harness();
    const judge = sessionFallbackJudge(() => ({}));
    const { host } = await harness.open({ flags: SMALL_NODES, judge, compressorFallback: pairOnly });
    let transcript: HostMessage[] = [];
    for (const text of TEXTS) transcript = await talk(host, transcript, text);

    const answer = await host.callTool("chat_recall", { question: QUESTION });
    expect(answer).toContain("inactive: no native judge model");
    expect(answer).not.toContain(PLANTED);
    expect(judge.requests.some((r) => "first" in (r.state as object) || "lines" in (r.state as object))).toBe(false);
    expect(host.tools.has("chat_recall")).toBe(true);
  });

  test("a judge failure during chat_recall yields the recall-failed text and is the last System One failure in status", async () => {
    harness = new Harness();
    const { host } = await harness.open({ flags: SMALL_NODES, judge: recallJudge("recall judge offline"), compressorFallback: pairOnly });
    let transcript: HostMessage[] = [];
    for (const text of TEXTS) transcript = await talk(host, transcript, text);

    const answer = await host.callTool("chat_recall", { question: QUESTION });
    expect(answer).toContain("[optchat recall] recall failed (");
    expect(answer).toContain("recall judge offline");
    expect(answer).not.toContain(PLANTED);

    const status = (await host.command("status")).map((notice) => notice.message).join("\n");
    expect(status).toContain("last System One failure: recall: recall judge offline");
  });
});
