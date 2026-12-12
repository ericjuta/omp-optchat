import { expect, spyOn, test } from "bun:test";
import { readdirSync } from "node:fs";
import { createOptChat } from "../src/index.ts";
import { openFakeHost, type FakeHost } from "./helpers/fake-host.ts";
import { ALL_GATES_OFF } from "./helpers/system1-chat.ts";

for (const flag of ["optchat-disposable", "no-optchat"]) {
  test(`${flag} takes precedence and opens no store or behavioral hooks`, async () => {
    const host = await openFakeHost(createOptChat(), {
      sessionFile: null, flags: { optchat: true, [flag]: true, "optchat-jobs": "0" },
    });
    try {
      expect(host.tools.size).toBe(0);
      expect(host.handlers.has("context")).toBe(false);
      expect(host.notices).toEqual([]);
      expect(readdirSync(host.directory)).toEqual([]);
    } finally { await host.close(); }
  });
}

for (const flag of ["optchat-disposable", "no-optchat"]) {
  test(`${flag} on a child attaches no parent view, tools or prompt`, async () => {
    const manager = {};
    const parent = await openFakeHost(createOptChat(), { artifactManager: manager, flags: ALL_GATES_OFF });
    const children: FakeHost[] = [];
    try {
      const first = parent.user("Orchid deployment uses port 4417.");
      await parent.context([first]);
      await parent.fire("agent_end", { messages: [first], willContinue: false });
      const start = { systemPrompt: [], prompt: "Find the Orchid deployment port." };
      const attached = await openFakeHost(createOptChat(), { artifactManager: manager, agentKind: "sub", flags: ALL_GATES_OFF });
      children.push(attached);
      // Control: the same child without the flag does get the parent's history.
      expect(attached.tools.has("zoom")).toBe(true);
      expect(JSON.stringify(await attached.fire("before_agent_start", start))).toContain("Orchid");
      const optedOut = await openFakeHost(createOptChat(), {
        artifactManager: manager, agentKind: "sub", flags: { ...ALL_GATES_OFF, optchat: true, [flag]: true },
      });
      children.push(optedOut);
      expect(optedOut.tools.size).toBe(0);
      expect(await optedOut.fire("before_agent_start", start)).toEqual([]);
      // Only the filter that drops stale evidence packs remains.
      expect(optedOut.handlers.get("context")).toHaveLength(1);
      expect(optedOut.notices).toEqual([]);
    } finally {
      for (const child of children) await child.close();
      await parent.close();
    }
  });
}

test("an in-memory host warns once before opening; an allocated but unwritten session does not", async () => {
  for (const sessionFile of [null, "allocated.jsonl"]) {
    const host = await openFakeHost(createOptChat(), { sessionFile });
    try {
      await host.fire("session_start");
      const warnings = host.notices.filter((item) => item.message.includes("--optchat-disposable"));
      expect(warnings).toHaveLength(sessionFile === null ? 1 : 0);
      if (sessionFile === null) expect(host.notices[0]?.type).toBe("warning");
      expect(host.tools.has("zoom")).toBe(true);
    } finally { await host.close(); }
  }
});

test("a headless in-memory host sends the warning to stderr, not just a no-op UI", async () => {
  const stderr = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const host = await openFakeHost(createOptChat(), { sessionFile: null, hasUI: false });
    try { expect(stderr).toHaveBeenCalledWith(expect.stringContaining("--no-session --optchat-disposable")); }
    finally { await host.close(); }
  } finally { stderr.mockRestore(); }
});
