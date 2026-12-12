import { expect, test } from "bun:test";
import { compare, prefix, replay, syntheticChat } from "../evals/cache/policy.ts";

test("rendered prefix counts UTF-8 bytes; only complete four-line blocks count towards the block proxy", () => {
  const lines = Array.from({ length: 8 }, (_, i) => `${i}+1|café 🪐\n`);
  const through = (n: number) => Buffer.byteLength(`<chat>\n${lines.slice(0, n).join("")}`);
  expect(prefix(lines, [...lines, "8+1|next\n"])).toEqual({
    shared: through(8), complete: through(8), previousBytes: through(8) + 7,
  });
  expect(prefix(lines, [...lines.slice(0, 5), "5+2|merged\n"]))
    .toMatchObject({ shared: through(5) + 2, complete: through(4) });
  expect(prefix(lines, ["0+2|merged\n"])).toMatchObject({ shared: through(0) + 2, complete: 0 });
  expect(prefix(lines.slice(0, 3), lines).complete).toBe(0);
});

test("no-pressure control: identical append-only views, cold first turn and no future probes", () => {
  const chat = syntheticChat(6);
  const turns = replay(chat, 8192, "baseline");
  expect(replay(chat, 8192, "cache-aware")).toEqual(turns);
  expect(turns[0].prefix).toEqual({ shared: 0, complete: 0, previousBytes: 0 });
  expect(turns.every(t => t.action === "append")).toBe(true);
  const report = compare(chat);
  expect(report.candidate).toEqual(report.baseline);
  expect(report.blockers).toEqual(["no protected batch", "no increase in whole-block prefix share"]);
  for (const counts of Object.values(report.probes)) {
    expect(counts).toEqual({ both: 21, gained: 0, lost: 0, neither: 0 });
  }
});

test("strict high-water trigger, oldest equal-width siblings first, and failed protection uses the normal batch", () => {
  const chat = syntheticChat(6);
  const limit = replay(chat, 8192, "baseline")[4].nodeBytes;
  const baseline = replay(chat, limit, "baseline");
  const candidate = replay(chat, limit, "cache-aware");
  expect(baseline[4].merges).toBe(0);
  // After two pairs, 0+2|2+2 is due before 4+1|5+1 (1.5 versus 1).
  // The free 0+4 parent adds an LF, so the last pair is also necessary.
  expect(baseline[5].parts.map(p => p.width)).toEqual([4, 2]);
  expect(candidate[5]).toEqual({ ...baseline[5], action: "fallback" });
});

test("free parents keep the LF; an unreachable target remains pending, not a cache success", () => {
  const record = { literal: "user: keep x", statement: "echo: failed", detail: "note" };
  const text = Object.values(record).join("\n");
  const turns = replay([record, record, record], 2 * Buffer.byteLength(text) - 1, "cache-aware");
  expect(turns[1].parts).toEqual([{ start: 0, width: 2, text: `${text}\n${text}` }]);
  expect(turns[1].pending).toBe(true);
  expect(turns[2].action).toBe("normal");
  expect(turns[2].pending).toBe(true);
  expect(compare([record], 1).blockers).toContain("unmet byte target");
  expect(() => replay([record], 0, "baseline")).toThrow("budget");
  expect(() => replay([{ ...record, detail: "🚀".repeat(128) }], 8192, "baseline")).toThrow("512");
});

test("both arms tile exactly the observed history and meet the same byte target on the fixture", () => {
  const chat = syntheticChat();
  for (const policy of ["baseline", "cache-aware"] as const) {
    const turns = replay(chat, 8192, policy);
    for (const [i, turn] of turns.entries()) {
      let next = 0, load = 0;
      for (const { start, width, text } of turn.parts) {
        expect(start).toBe(next);
        expect(start % width).toBe(0);
        expect(Number.isInteger(Math.log2(width))).toBe(true);
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(512);
        load += Buffer.byteLength(text);
        next += width;
      }
      expect(next).toBe(i + 1);
      expect(turn.nodeBytes).toBe(load);
      expect(load).toBeLessThanOrEqual(turn.merges ? 4096 : 8192);
      if (turn.action === "protected") {
        expect(turn.parts.slice(0, 4)).toEqual(turns[i - 1].parts.slice(0, 4));
        expect(turn.parts.slice(-4).map(p => p.width)).toEqual([1, 1, 1, 1]);
        expect(turn.prefix.complete).toBeGreaterThan(0);
      }
    }
  }
});

test("paired replay is deterministic and counts gains separately from lost probes", () => {
  const chat = syntheticChat();
  const report = compare(chat);
  expect(compare()).toEqual(report);
  expect(report).toMatchObject({ providerCalls: 0, usd: 0 });
  expect(report.candidate.protectedTurns).toBeGreaterThan(0);
  expect(report.candidate.fallbacks).toBeGreaterThan(0);
  expect(report.blockers).toContain("lost literal");
  expect(report.blockers).toContain("lost statement");
  const views = (policy: "baseline" | "cache-aware") => replay(chat, report.budget, policy)
    .map(t => t.parts.map(p => p.text).join(" ").replaceAll("\n", " "));
  const a = views("baseline"), b = views("cache-aware");
  for (const key of ["literal", "statement"] as const) {
    // Independent check from flattened text. Each fixture fact has a unique spelling.
    const expected = [0, 0, 0, 0];
    for (const [i, r] of chat.entries()) {
      for (let j = i; j < chat.length; j++) {
        expected[2 * Number(a[j].includes(r[key])) + Number(b[j].includes(r[key]))]++;
      }
    }
    const { neither, gained, lost, both } = report.probes[key];
    expect([neither, gained, lost, both]).toEqual(expected);
  }
});
