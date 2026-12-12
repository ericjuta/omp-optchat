import { expect, test } from "bun:test";
import type { Answer } from "@oh-my-pi/pi-ai";
import { createOptChat } from "../src/index.ts";
import { openFakeHost, type FakeHost, type HostMessage } from "./helpers/fake-host.ts";
import { fakeJudge, noul } from "./helpers/fake-judge.ts";
import { ALL_GATES_OFF, Harness, SEED_TEXTS, SMALL_NODES, talk, until } from "./helpers/system1-chat.ts";

function high(host: FakeHost) {
  host.ctx.getContextUsage = () => ({ tokens: 94_000, contextWindow: 100_000, percent: 94 });
}

function warnings(host: FakeHost) {
  return host.notices.filter(n => n.type === "warning" && n.message.includes("context pressure"));
}

test("pressure is out of band, once per threshold and scoped to the active session", async () => {
  const host = await openFakeHost(createOptChat(), { flags: ALL_GATES_OFF });
  try {
    high(host);
    const start = [host.user("sensitive input")];
    const request = await host.context(start);
    expect(await host.context(start)).toEqual(request);
    expect(JSON.stringify(request)).not.toContain("context pressure");
    expect(warnings(host)).toHaveLength(1);
    expect(warnings(host)[0]!.message).not.toContain("sensitive");
    expect(warnings(host)[0]!.message).toContain("6000 tokens remaining");
    expect(JSON.stringify(await host.command("status"))).toContain("turn text 15 bytes");
    host.ctx.getContextUsage = () => { throw new Error("transient private problem"); };
    expect(await host.context(start)).toEqual(request);
    expect(host.aborts).toBe(0);
    await host.fire("session_switch");
    expect(JSON.stringify(await host.command("status"))).not.toContain("context pressure");
  } finally { await host.close(); }
});

test("a task child without a UI shows its warning in the parent", async () => {
  const manager = {};
  const options = { flags: ALL_GATES_OFF, artifactManager: manager };
  const parent = await openFakeHost(createOptChat(), options);
  let child: FakeHost | undefined;
  try {
    child = await openFakeHost(createOptChat(), { ...options, agentKind: "sub", hasUI: false });
    high(child);
    await child.context([child.user("a private question")]);
    expect(warnings(child)).toHaveLength(0);
    expect(warnings(parent)).toHaveLength(1);
    expect(warnings(parent)[0]!.message).toContain("child");
    expect(warnings(parent)[0]!.message).not.toContain("private");
    // Once the parent revokes the view, the child cannot reach its UI.
    await parent.fire("session_switch");
    child.ctx.getContextUsage = () => ({ tokens: 99_000, contextWindow: 100_000, percent: 99 });
    await child.context([child.user("after revocation")]);
    expect(warnings(parent)).toHaveLength(1);
  } finally { await child?.close(); await parent.close(); }
});

test("a prefetch that outlives a session switch does not restore the old turn's sample", async () => {
  const harness = new Harness();
  const held = Promise.withResolvers<Record<string, Answer>>();
  let hold = false;
  const lines = (keys: string[]) => keys.some((key) => /^\d+\+\d+$/.test(key));
  const judge = fakeJudge((request) => {
    const keys = Object.keys(request.questions);
    if (hold && lines(keys)) return held.promise;
    return Object.fromEntries(keys.map((key): [string, Answer] => [key, noul(0)]));
  });
  try {
    const { host } = await harness.open({ judge, flags: { ...ALL_GATES_OFF, ...SMALL_NODES, "no-optchat-prefetch": false } });
    const status = async () => (await host.command("status")).at(-1)!.message;
    let transcript: HostMessage[] = [];
    for (const text of SEED_TEXTS) transcript = await talk(host, transcript, text);
    await until(async () => /queued merges: 0;/.test(await status()) && (await status()).includes("compressor jobs running: 0"), "merged view");
    hold = true;
    const asked = judge.requests.length;
    const stale = host.context([...transcript, host.user("which drink was for two?")]);
    await until(() => judge.requests.slice(asked).some((request) => lines(Object.keys(request.questions))), "held prefetch");
    await host.fire("session_switch");
    high(host);
    const last = judge.requests.at(-1)!;
    hold = false;
    held.resolve(Object.fromEntries(Object.keys(last.questions).map((key): [string, Answer] => [key, noul(0)])));
    await stale;
    expect(warnings(host)).toHaveLength(0);
    expect(await status()).not.toContain("context pressure");
    // The new session still gets its own first warning.
    await host.context([host.user("a new session's request")]);
    expect(warnings(host)).toHaveLength(1);
  } finally { held.resolve({}); await harness.close(); }
});

test("a child reports its frozen view only while attached to the publisher", async () => {
  const manager = {};
  const options = { flags: ALL_GATES_OFF, artifactManager: manager };
  const parent = await openFakeHost(createOptChat(), options);
  let child: FakeHost | undefined;
  try {
    child = await openFakeHost(createOptChat(), { ...options, agentKind: "sub" });
    high(child);
    expect(await child.context([child.user("a private question")])).toBeUndefined();
    expect(warnings(child)).toHaveLength(1);
    expect(warnings(child)[0]!.message).toContain("child");
    expect(warnings(child)[0]!.message).not.toContain("private");
    await parent.fire("session_switch");
    child.ctx.getContextUsage = () => ({ tokens: 99_000, contextWindow: 100_000, percent: 99 });
    await child.context([child.user("after revocation")]);
    expect(warnings(child)).toHaveLength(1);
  } finally { await child?.close(); await parent.close(); }
});
