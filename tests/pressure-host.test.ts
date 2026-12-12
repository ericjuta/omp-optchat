import { expect, test } from "bun:test";
import { createOptChat } from "../src/index.ts";
import { openFakeHost, type FakeHost } from "./helpers/fake-host.ts";
import { ALL_GATES_OFF } from "./helpers/system1-chat.ts";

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
