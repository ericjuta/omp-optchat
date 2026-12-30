import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDataset, main, replay, retention, signTest, significantTokens } from "../evals/compressor/replay-length.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function runDirectory(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "compressor-replay-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
  return root;
}

const jsonl = (rows: readonly unknown[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
/** A reply of exactly `bytes` bytes; the filler is one token that no input has. */
const sized = (text: string, bytes: number): string => `${text} `.padEnd(bytes, "x");

const LONG = "tool: zebrafish ran src/memory.ts:1731 with 16,384 bytes left";
const SHORT = "echo: 12 checks passed";

/** The jev merge format. Over 512 on the first try: baseline twice (530 and 560), candidate never. */
function mergeRun(): Promise<string> {
  const chains = [
    { task: "a", arm: "baseline", replies: [sized(LONG, 530), sized("tool: zebrafish ran src/memory.ts:1731", 500)] },
    { task: "a", arm: "candidate", replies: [sized("tool: zebrafish ran with 16384 bytes left", 400)] },
    { task: "b", arm: "baseline", replies: [sized(SHORT, 560), sized(SHORT, 505)] },
    { task: "b", arm: "candidate", replies: [sized(SHORT, 510)] },
  ];
  const hard = { byte: false, refusal: false, head: false, falseSpeaker: false, marker: false };
  return runDirectory({
    "merge-inputs.json": JSON.stringify([{ id: "a", input: LONG }, { id: "b", input: SHORT }]),
    "merge-attempts.jsonl": jsonl(chains.flatMap(({ task, arm, replies }) => replies.map((reply, at) => ({
      task, arm, repetition: 0, memoryAttempt: at + 1, retry: at === 0 ? null : "length",
      bytes: reply.length, reply, hard: { ...hard, byte: reply.length > 512 },
    })))),
    "merge-results.jsonl": jsonl(chains.map(({ task, arm, replies }) => ({ task, arm, repetition: 0, attempts: [], final: replies.at(-1), hard }))),
  });
}

/** The system-prompt A/B format: C opens over the limit with a false user tag, H opens with a head. */
function abRun(): Promise<string> {
  const attempt = (number: number, reply: string, flags: { head?: boolean; falseUser?: boolean } = {}) =>
    ({ attempt: number, bytes: reply.length, over: reply.length > 512, head: false, falseUser: false, marker: false, ...flags, reply });
  const c = [attempt(1, sized(SHORT, 520), { falseUser: true }), attempt(2, sized(SHORT, 500))];
  const h = [attempt(1, sized(SHORT, 300), { head: true }), attempt(2, sized(SHORT, 300))];
  return runDirectory({
    "tasks.jsonl": jsonl([{ id: "t01", instruction: `Compaction: compress message 7\n<input>\n${SHORT}\n</input>` }]),
    "results.jsonl": jsonl([
      { task: "t01", arm: "C", attempts: c, final: c[1]!.reply },
      { task: "t01", arm: "H", attempts: h, final: h[1]!.reply },
    ]),
  });
}

test("merge run: a wider limit keeps the first reply, which removes its retry and restores what the retry dropped", async () => {
  const report = replay(loadDataset(await mergeRun()), [512, 544]);
  expect(report.format).toBe("merge");
  const [tight, wide] = report.arms.baseline!.limits;
  expect(tight).toMatchObject({ limit: 512, firstFit: 0, attempts: 4, retries: 2, retryRate: 1, finalFitRate: 1, unresolved: 0 });
  expect(wide).toMatchObject({ limit: 544, firstFit: 1, firstFitRate: 0.5, attempts: 3, retries: 1, retryRate: 0.5, finalFitRate: 1 });
  // Task a: the kept retry has one of two facts; the 530-byte first reply has both. Task b always has its one fact.
  expect(tight!.finalRetention.facts).toBe(0.75);
  expect(wide!.finalRetention.facts).toBe(1);
  expect(report.arms.candidate!.limits.map((row) => row.firstFitRate)).toEqual([1, 1]);
});

test("merge run: fewer retries pass only while the paired lines keep as much of the input", async () => {
  const [comparison] = replay(loadDataset(await mergeRun()), [512, 544]).comparisons;
  expect(comparison).toMatchObject({ reference: "baseline", variant: "candidate", pairs: 2, tasks: 2 });
  const [tight, wide] = comparison!.limits;
  expect(tight).toMatchObject({ firstFitGained: 2, firstFitLost: 0, retryCallsDifference: -2 });
  expect(tight!.verdict).toEqual({ cutsRetryRate: true, keepsRetention: true, addsNoGuards: true, passes: true });
  // At 544 the baseline keeps its fuller first reply, and the candidate is one fact of two behind it on task a.
  expect(wide!.finalRetention.facts).toMatchObject({ meanDifference: -0.25, tasksLower: 1, tasksTied: 1 });
  expect(wide!.verdict).toEqual({ cutsRetryRate: true, keepsRetention: false, addsNoGuards: true, passes: false });
});

test("ab run: retry causes come from the reply before, and a wider limit never excuses another defect", async () => {
  const report = replay(loadDataset(await abRun()), [490, 512, 544]);
  expect(report.format).toBe("ab");
  const { C, H } = report.arms;
  expect(C!.recordedRetryCauses).toEqual({ length: 1 });
  expect(H!.recordedRetryCauses).toEqual({ head: 1 });
  expect(C!.withInput).toBe(1);
  // Below the recorded limit the 500-byte line would have needed a retry nobody made.
  expect(C!.limits.map(({ firstFit, retryCauses, unresolved }) => ({ firstFit, retryCauses, unresolved }))).toEqual([
    { firstFit: 0, retryCauses: { length: 1 }, unresolved: 1 },
    { firstFit: 0, retryCauses: { length: 1 }, unresolved: 0 },
    { firstFit: 1, retryCauses: { falseUser: 1 }, unresolved: 0 },
  ]);
  expect(report.comparisons[0]).toMatchObject({ reference: "H", variant: "C", pairs: 1 });
  expect(report.comparisons[0]!.limits[1]!.newGuardPairs).toBe(1);
});

test("lexical retention counts distinct facts and words of the input, whatever else the line says", () => {
  const input = significantTokens("The gate in src/memory.ts:1731 kept 16,384 bytes, then kept v0.19.4; CI passed.");
  expect([...input.facts].sort()).toEqual(["16384", "ci", "src/memory.ts:1731", "v0.19.4"]);
  expect([...input.words].sort()).toEqual(["bytes", "gate", "kept", "passed"]);
  expect(retention(input, "v0.19.4 kept 16384 bytes; 99 others failed in src/index.ts")).toEqual({ facts: 0.5, words: 0.5, all: 0.5 });
  expect(retention(input, null)).toEqual({ facts: 0, words: 0, all: 0 });
  expect(retention(undefined, "anything")).toEqual({ facts: null, words: null, all: null });
});

test("sign test is exact and two-sided", () => {
  expect(signTest(0, 5)).toBe(0.0625);
  expect(signTest(11, 1)).toBe(26 / 4096);
  expect(signTest(0, 0)).toBe(1);
});

test("a record whose size disagrees with its reply is rejected", async () => {
  const attempts = [{ attempt: 1, bytes: 10, over: false, head: false, falseUser: false, marker: false, reply: "short" }];
  const root = await runDirectory({ "results.jsonl": jsonl([{ task: "t01", arm: "C", attempts, final: "short" }]) });
  expect(() => loadDataset(root)).toThrow("records 10 bytes, its reply has 5");
});

test("the replay reaches no provider, prints no chat text and repeats byte for byte", async () => {
  const script = await Bun.file(join(import.meta.dir, "../evals/compressor/replay-length.ts")).text();
  // scanImports rejects a shebang line.
  const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(script.replace(/^#!.*\n/, "")).map((entry) => entry.path);
  expect(imports.filter((path) => !["node:fs", "node:path", "node:util"].includes(path))).toEqual([]);

  const deny = Object.assign((): never => { throw new Error("the replay made a network call"); }, { preconnect: globalThis.fetch.preconnect });
  const fetched = spyOn(globalThis, "fetch").mockImplementation(deny);
  try {
    const args = ["--run", await mergeRun(), "--run", await abRun(), "--limit", "544,512"];
    const text = main(args);
    const json = main([...args, "--json"]);
    expect(fetched).not.toHaveBeenCalled();
    expect(main(args)).toBe(text);
    expect(JSON.parse(json).limits).toEqual([512, 544]);
    for (const output of [text, json]) expect(output).not.toContain("zebrafish");
  } finally {
    fetched.mockRestore();
  }
});
