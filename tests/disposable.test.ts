import { expect, spyOn, test } from "bun:test";
import { readdirSync } from "node:fs";
import { createOptChat } from "../src/index.ts";
import { openFakeHost } from "./helpers/fake-host.ts";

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
