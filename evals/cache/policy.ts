/// <reference types="bun" />
/** #944: synthetic main-view replay only. No store, model, host, or provider. */
const NODE_BYTES = 512;
const BLOCK = 4;
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

type RecordInput = { literal: string; statement: string; detail: string };
export function syntheticChat(count = 128): RecordInput[] {
  return Array.from({ length: count }, (_, i) => {
    const id = String(i).padStart(3, "0");
    return {
      literal: `user: Keep café/plan_${id}.ts`,
      statement: i % 2 ? `echo: Check ${id} failed.` : `user: Do not publish draft ${id}.`,
      detail: "Review the notes before sharing. ".repeat(7 + i % 4),
    };
  });
}

type Part = { start: number; width: number; text: string };
const size = (parts: Part[]) => parts.reduce((sum, part) => sum + bytes(part.text), 0);

// Free nodes keep the source. The fake compressor drops filler, then keeps
// complete fact lines in source order. It never reads the probe scores.
function parent(left: Part, right: Part): Part {
  let text = `${left.text}\n${right.text}`;
  if (bytes(text) > NODE_BYTES) {
    const lines: string[] = [];
    for (const line of text.split("\n")) {
      if (line.startsWith("Review the notes")) continue;
      if (bytes([...lines, line].join("\n")) > NODE_BYTES) break;
      lines.push(line);
    }
    text = lines.join("\n");
  }
  return { start: left.start, width: left.width * 2, text };
}

// Memory.coarsen with all parents ready. In a protected trial only the
// middle may change. Both trials start from the same unmodified parts.
function coarsen(input: Part[], end: number, target: number, protectedTrial = false) {
  const parts = input.slice();
  let load = size(parts);
  while (load > target) {
    let best = -1;
    let due = -1;
    for (let j = protectedTrial ? BLOCK : 0; j + 1 < parts.length; j++) {
      const { start, width } = parts[j];
      if (start % (2 * width) || width !== parts[j + 1].width) continue;
      const stop = start + 2 * width;
      if (protectedTrial && stop > end - BLOCK) continue;
      const age = (end - (stop - 1)) / width;
      if (age > due) {
        best = j;
        due = age;
      }
    }
    if (best < 0) break;
    const a = parts[best], b = parts[best + 1];
    const merged = parent(a, b);
    load += bytes(merged.text) - bytes(a.text) - bytes(b.text);
    parts.splice(best, 2, merged);
  }
  return { parts, load };
}

function render(part: Part) {
  return `${part.start}+${part.width}|${part.text.replace(/\r\n?|\n/g, " ")}\n`;
}

/** Byte prefix of rendered views, rounded down separately to complete four-line cuts. */
export function prefix(previous: string[], current: string[]) {
  const view = (lines: string[]) => Buffer.from(`<chat>\n${lines.join("")}</chat>`);
  const a = view(previous), b = view(current);
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++;
  let complete = 0;
  let offset = bytes("<chat>\n");
  for (const [i, line] of previous.entries()) {
    offset += bytes(line);
    if (offset > shared) break;
    if ((i + 1) % BLOCK === 0) complete = offset;
  }
  return { shared, complete, previousBytes: a.length };
}

export interface Turn {
  action: "append" | "normal" | "protected" | "fallback";
  parts: Part[];
  nodeBytes: number;
  pending: boolean;
  merges: number;
  prefix: { shared: number; complete: number; previousBytes: number };
}

export function replay(chat: readonly RecordInput[], budget: number, policy: "baseline" | "cache-aware"): Turn[] {
  if (!Number.isSafeInteger(budget) || budget <= 0) throw new Error("Expected a positive byte budget");
  const target = Math.max(1, Math.floor(budget / 2));
  let parts: Part[] = [];
  let pending = false;
  return chat.map((record, i) => {
    const previous = parts.map(render);
    const text = [record.literal, record.statement, record.detail].join("\n");
    if (bytes(text) > NODE_BYTES) throw new Error("Synthetic leaves must fit in 512 bytes");
    parts = [...parts, { start: i, width: 1, text }];
    let action: Turn["action"] = "append";
    if (pending || size(parts) > budget) {
      const normal = coarsen(parts, i + 1, target);
      let chosen = normal;
      action = "normal";
      // Do not change a batch that already preserves the first full block.
      if (policy === "cache-aware" && previous.length >= BLOCK &&
          parts.slice(0, BLOCK).some((part, j) => normal.parts[j] !== part)) {
        const trial = coarsen(parts, i + 1, target, true);
        if (trial.load <= target) {
          chosen = trial;
          action = "protected";
        } else action = "fallback";
      }
      parts = chosen.parts;
      pending = chosen.load > target;
    }
    const lines = parts.map(render);
    return {
      action, parts, nodeBytes: size(parts), pending,
      merges: previous.length + 1 - parts.length,
      prefix: i ? prefix(previous, lines) : { shared: 0, complete: 0, previousBytes: 0 },
    };
  });
}

function summary(turns: Turn[], budget: number) {
  const sum = (f: (turn: Turn) => number) => turns.reduce((n, turn) => n + f(turn), 0);
  return {
    merges: sum(t => t.merges), mergeTurns: turns.filter(t => t.merges).length,
    protectedTurns: turns.filter(t => t.action === "protected").length,
    fallbacks: turns.filter(t => t.action === "fallback").length,
    overBudget: turns.filter(t => t.nodeBytes > budget).length,
    pendingTurns: turns.filter(t => t.pending).length,
    totalNodeBytes: sum(t => t.nodeBytes), previousViewBytes: sum(t => t.prefix.previousBytes),
    sharedBytes: sum(t => t.prefix.shared), wholeBlockBytes: sum(t => t.prefix.complete),
  };
}

export function compare(chat: readonly RecordInput[] = syntheticChat(), budget = 8192) {
  const baseline = replay(chat, budget, "baseline");
  const candidate = replay(chat, budget, "cache-aware");
  const counts = () => ({ both: 0, lost: 0, gained: 0, neither: 0 });
  const probes = { literal: counts(), statement: counts() };
  // Score the same facts at the same ages, including after subsequent batches.
  for (const [i, turn] of baseline.entries()) {
    const visible = (parts: Part[]) => new Set(parts.flatMap(p => p.text.split("\n")));
    const a = visible(turn.parts), b = visible(candidate[i].parts);
    for (const record of chat.slice(0, i + 1)) {
      for (const key of ["literal", "statement"] as const) {
        const left = a.has(record[key]), right = b.has(record[key]);
        const outcome = left === right ? (left ? "both" : "neither") : (left ? "lost" : "gained");
        probes[key][outcome]++;
      }
    }
  }
  const a = summary(baseline, budget), b = summary(candidate, budget);
  // A proxy can rule out a proposal, never establish quality or authorize adoption.
  const blockers: string[] = [];
  if (a.overBudget || b.overBudget || a.pendingTurns || b.pendingTurns) blockers.push("unmet byte target");
  if (!b.protectedTurns) blockers.push("no protected batch");
  if (b.wholeBlockBytes * a.previousViewBytes <= a.wholeBlockBytes * b.previousViewBytes) {
    blockers.push("no increase in whole-block prefix share");
  }
  if (probes.literal.lost) blockers.push("lost literal");
  if (probes.statement.lost) blockers.push("lost statement");
  return {
    providerCalls: 0, usd: 0, turns: chat.length, budget,
    baseline: a, candidate: b, probes, blockers,
  };
}

if (import.meta.main) console.log(JSON.stringify(compare(), null, 2));
