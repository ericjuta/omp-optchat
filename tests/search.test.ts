import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Memory, utf8Bytes, type MemoryOptions, type Summarize } from "../src/memory.ts";
import { Store } from "../src/store.ts";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  const failures: unknown[] = [];
  // LIFO: every Memory closes before its Store, and Stores close before rm.
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "search test cleanup failed");
});

async function openStore(): Promise<Store> {
  const root = await mkdtemp(join(tmpdir(), "optchat-search-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const store = await Store.open(join(root, "chat"));
  cleanups.push(() => store.close());
  return store;
}

/** Summaries that always fail: nothing is built unless a test saves a node itself. */
const noCompactor: Summarize = async () => {
  throw new Error("no compactor in this test");
};

function memoryOver(store: Store, options: MemoryOptions = {}, summarize: Summarize = noCompactor): Memory {
  const memory = new Memory(store, summarize, { report: () => {}, ...options });
  cleanups.push(() => memory.close());
  return memory;
}

function saveText(store: Store, l: number, i: number, text: string): void {
  store.saveNode({ l, i, text, size: utf8Bytes(text) });
}

/** `length` messages, then every node of the full tree with `text(l, i)`; undefined leaves a node unbuilt. */
function seedTree(
  store: Store,
  length: number,
  text: (l: number, i: number) => string | undefined = (l, i) => `L${l}N${i}`,
): void {
  for (let i = 0; i < length; i++) store.append("talk", `message ${i}`);
  for (let l = 0, width = 1; width <= length; l++, width *= 2) {
    for (let i = 0; (i + 1) * width <= length; i++) {
      const value = text(l, i);
      if (value !== undefined) saveText(store, l, i, value);
    }
  }
}

describe("Memory.search", () => {
  test("every term must appear, case-insensitively, and hits come newest first", async () => {
    const store = await openStore();
    store.append("user", "Deploy the BUILD to /srv/app");
    store.append("talk", "build passed");
    store.append("talk", "deploy notes only");
    store.append("talk", "The Build and deploy finished");
    const memory = memoryOver(store);
    expect(memory.search("build deploy").hits.map((hit) => hit.id)).toEqual([3, 0]);
    expect(memory.search("BUILD").hits.map((hit) => hit.id)).toEqual([3, 1, 0]);
    expect(memory.search("  build \t ").hits.map((hit) => hit.id)).toEqual([3, 1, 0]);
  });

  test("a hyphenated or punctuated term matches as written, not split into its words", async () => {
    const store = await openStore();
    store.append("echo", "function get-key-string(key) returns src/app_v2.ts:41");
    store.append("talk", "get the key as a string");
    const memory = memoryOver(store);
    expect(memory.search("get-key-string").hits.map((hit) => hit.id)).toEqual([0]);
    expect(memory.search("GET-KEY-STRING src/app_v2.ts:41").hits.map((hit) => hit.id)).toEqual([0]);
    expect(memory.search("get-key-strings").hits).toEqual([]);
  });

  test("the kind filter keeps only that kind", async () => {
    const store = await openStore();
    store.append("user", "build it");
    store.append("talk", "build done");
    store.append("note", "build note");
    const memory = memoryOver(store);
    expect(memory.search("build", { kind: "talk" }).hits.map((hit) => [hit.id, hit.kind])).toEqual([[1, "talk"]]);
  });

  test("memory tool calls and mark-prefixed results are never hits; other tool records are", async () => {
    const store = await openStore();
    store.append("tool", 'chat_search {"text":"build"}');
    store.append("tool", 'zoom {"id":0,"n":1}');
    store.append("tool", 'chat_recall {"question":"build"}');
    store.append("echo", "[optchat search] 1 hits for \"build\" (newest first)\n0|user|build");
    store.append("echo", "[optchat recall] the build was on Tuesday");
    store.append("echo", "result: [optchat search] build output");
    store.append("tool", 'bash {"command":"build"}');
    store.append("user", "build");
    const memory = memoryOver(store);
    expect(memory.search("build").hits.map((hit) => hit.id)).toEqual([7, 6, 5]);
  });

  test("a limit returns that many hits, and next pages to the older ones exactly once", async () => {
    const store = await openStore();
    for (let i = 0; i < 5; i++) store.append("talk", `note ${i}`);
    const memory = memoryOver(store);
    const first = memory.search("note", { limit: 2 });
    expect(first.hits.map((hit) => hit.id)).toEqual([4, 3]);
    expect(first.next).toBe(3);
    const second = memory.search("note", { limit: 2, before: first.next! });
    expect(second.hits.map((hit) => hit.id)).toEqual([2, 1]);
    expect(second.next).toBe(1);
    const third = memory.search("note", { limit: 2, before: second.next! });
    expect(third.hits.map((hit) => hit.id)).toEqual([0]);
    expect(third.next).toBeNull();
  });

  test("next is null when the remaining matches fit the limit exactly", async () => {
    const store = await openStore();
    for (let i = 0; i < 3; i++) store.append("talk", `note ${i}`);
    const memory = memoryOver(store);
    expect(memory.search("note", { limit: 3 })).toEqual({
      hits: [
        { id: 2, kind: "talk", date: store.messages[2]!.date, snippet: "note 2" },
        { id: 1, kind: "talk", date: store.messages[1]!.date, snippet: "note 1" },
        { id: 0, kind: "talk", date: store.messages[0]!.date, snippet: "note 0" },
      ],
      next: null,
    });
  });

  test("before past the end is the same as no bound, and a bound excludes its own id", async () => {
    const store = await openStore();
    store.append("talk", "note a");
    store.append("talk", "note b");
    const memory = memoryOver(store);
    expect(memory.search("note", { before: 999 }).hits.map((hit) => hit.id)).toEqual([1, 0]);
    expect(memory.search("note", { before: 1 }).hits.map((hit) => hit.id)).toEqual([0]);
    // A bound that hides every hit names the unbounded count, so a caller learns its own filter did it.
    expect(memory.search("note", { before: 0 })).toEqual({
      hits: [],
      next: null,
      termCountsUnfiltered: [{ term: "note", messages: 2 }],
    });
  });

  test("hits carry the stored ISO date", async () => {
    const store = await openStore();
    store.append("talk", "dated build", new Date("2026-10-11T12:00:00.000Z"));
    const memory = memoryOver(store);
    expect(memory.search("build").hits).toEqual([
      { id: 0, kind: "talk", date: "2026-10-11T12:00:00.000Z", snippet: "dated build" },
    ]);
  });

  test("a snippet is one bounded line around the first match, with cut marks on both ends", async () => {
    const store = await openStore();
    const body = `${"alpha beta\n".repeat(60)}needle here\n${"gamma delta\n".repeat(60)}`;
    store.append("talk", body);
    const memory = memoryOver(store);
    const [hit] = memory.search("needle").hits;
    expect(hit!.snippet).toContain("needle here");
    expect(hit!.snippet).not.toMatch(/[\r\n]/);
    expect(hit!.snippet.startsWith("…")).toBe(true);
    expect(hit!.snippet.endsWith("…")).toBe(true);
    expect(utf8Bytes(hit!.snippet)).toBeLessThanOrEqual(240 + utf8Bytes("……"));
  });

  test("a match at the start has no leading cut mark, and multi-byte text is never split", async () => {
    const store = await openStore();
    store.append("talk", "needle first");
    store.append("talk", `${"é".repeat(200)} needle ${"漢".repeat(100)}`);
    const memory = memoryOver(store);
    const [long, short] = memory.search("needle").hits;
    expect(short!.snippet).toBe("needle first");
    expect(long!.snippet).toContain("needle");
    expect(long!.snippet).not.toContain("\uFFFD");
    expect(long!.snippet.startsWith("…")).toBe(true);
    expect(utf8Bytes(long!.snippet)).toBeLessThanOrEqual(240 + utf8Bytes("……"));
  });

  test("the search text is validated, and a bad option throws RangeError", async () => {
    const store = await openStore();
    store.append("talk", "anything");
    const memory = memoryOver(store);
    const bad: Array<[string, () => unknown]> = [
      ["blank text", () => memory.search("   ")],
      ["text over 200 characters", () => memory.search("x".repeat(201))],
      ["more than 8 words", () => memory.search("a b c d e f g h i")],
      ["an unknown kind", () => memory.search("a", { kind: "bogus" as never })],
      ["limit 0", () => memory.search("a", { limit: 0 })],
      ["limit 51", () => memory.search("a", { limit: 51 })],
      ["fractional limit", () => memory.search("a", { limit: 1.5 })],
      ["negative before", () => memory.search("a", { before: -1 })],
      ["fractional before", () => memory.search("a", { before: 1.5 })],
    ];
    for (const [name, call] of bad) expect(call, name).toThrow(RangeError);
    expect(memory.search("a", { limit: 50 }).hits).toHaveLength(1);
    expect(memory.search("x".repeat(200)).hits).toEqual([]);
  });
});

describe("Memory.rankMessages", () => {
  test("ranks by inverse document frequency: a rare word outranks a common one, and a word in most messages weighs nothing", async () => {
    const store = await openStore();
    store.append("talk", "deploy finished");
    store.append("talk", "Deploy, the BILLING service!");
    store.append("talk", "deploy again");
    store.append("talk", "deploy notes");
    const memory = memoryOver(store);
    // "deploy" is in every message, so it weighs 0; only message 1 holds "billing".
    expect(memory.rankMessages("billing deploy", { limit: 5 })).toEqual([1]);
  });

  test("a message matching a rarer term outranks one matching only a commoner term", async () => {
    const store = await openStore();
    store.append("talk", "alpha beta");
    store.append("talk", "alpha only");
    for (let i = 0; i < 8; i++) store.append("talk", `filler ${i}`);
    const memory = memoryOver(store);
    // alpha is in 2 of 10 messages, beta in 1: message 0 holds both terms and so scores highest.
    expect(memory.rankMessages("alpha beta", { limit: 5 })).toEqual([0, 1]);
  });

  test("terms are lowercased, split on non-letters and digits, deduplicated, and drop words under 3 characters", async () => {
    const store = await openStore();
    store.append("talk", "invoice 42 is due");
    store.append("talk", "nothing here");
    for (let i = 0; i < 8; i++) store.append("talk", `filler ${i}`);
    const memory = memoryOver(store);
    expect(memory.rankMessages("INVOICE, invoice; 42!", { limit: 5 })).toEqual([0]);
    // "is", "it", "a" and "42" are under 3 characters: no term is left to rank by.
    expect(memory.rankMessages("is it a 42?", { limit: 5 })).toEqual([]);
    expect(memory.rankMessages("a of to", { limit: 5 })).toEqual([]);
    expect(memory.rankMessages("   ", { limit: 5 })).toEqual([]);
  });

  test("memory tool call records and search or recall results are never ranked", async () => {
    const store = await openStore();
    store.append("tool", 'zoom {"id":1,"n":1}');
    store.append("echo", "[optchat search] alpha");
    store.append("echo", "[optchat recall] alpha");
    store.append("talk", "alpha");
    for (let i = 0; i < 8; i++) store.append("talk", `filler ${i}`);
    const memory = memoryOver(store);
    expect(memory.rankMessages("alpha", { limit: 5 })).toEqual([3]);
  });

  test("before bounds the scan as in search, and the term weights come from the messages scanned", async () => {
    const store = await openStore();
    store.append("talk", "alpha");
    for (let i = 0; i < 5; i++) store.append("talk", `filler ${i}`);
    store.append("talk", "alpha");
    const memory = memoryOver(store);
    expect(memory.rankMessages("alpha", { limit: 5 })).toEqual([6, 0]);
    expect(memory.rankMessages("alpha", { limit: 5, before: 6 })).toEqual([0]);
  });

  test("ties go to the newer message, and the limit caps the result", async () => {
    const store = await openStore();
    store.append("talk", "alpha");
    store.append("talk", "alpha");
    store.append("talk", "alpha");
    for (let i = 0; i < 8; i++) store.append("talk", `filler ${i}`);
    const memory = memoryOver(store);
    expect(memory.rankMessages("alpha", { limit: 5 })).toEqual([2, 1, 0]);
    expect(memory.rankMessages("alpha", { limit: 2 })).toEqual([2, 1]);
  });

  test("invalid limit or before throws RangeError", async () => {
    const store = await openStore();
    store.append("talk", "alpha");
    const memory = memoryOver(store);
    for (const limit of [0, 51, 1.5, Number.NaN]) {
      expect(() => memory.rankMessages("alpha", { limit })).toThrow(RangeError);
    }
    expect(() => memory.rankMessages("alpha", { limit: 1, before: -1 })).toThrow(RangeError);
  });
});

describe("Memory.zoom depth", () => {
  test("depth 1 is the two children, exactly as before", async () => {
    const store = await openStore();
    seedTree(store, 8);
    const memory = memoryOver(store);
    expect(memory.zoom(0, 8, 0, 1)).toEqual({
      text: "0+4|L2N0\n4+4|L2N1",
      next: null,
      totalBytes: utf8Bytes("0+4|L2N0\n4+4|L2N1"),
      offset: 0,
    });
    expect(memory.zoom(0, 8).text).toBe(memory.zoom(0, 8, 0, 1).text);
  });

  test("depth 2 opens four lines two levels down, and depth 3 opens all eight leaves", async () => {
    const store = await openStore();
    seedTree(store, 8);
    const memory = memoryOver(store);
    expect(memory.zoom(0, 8, 0, 2).text).toBe("0+2|L1N0\n2+2|L1N1\n4+2|L1N2\n6+2|L1N3");
    expect(memory.zoom(0, 8, 0, 3).text).toBe(
      ["0+1|L0N0", "1+1|L0N1", "2+1|L0N2", "3+1|L0N3", "4+1|L0N4", "5+1|L0N5", "6+1|L0N6", "7+1|L0N7"].join("\n"),
    );
  });

  test("depth counts from the addressed line, not from the root", async () => {
    const store = await openStore();
    seedTree(store, 8);
    const memory = memoryOver(store);
    expect(memory.zoom(4, 4, 0, 2).text).toBe("4+1|L0N4\n5+1|L0N5\n6+1|L0N6\n7+1|L0N7");
  });

  test("invalid depths and combinations throw RangeError", async () => {
    const store = await openStore();
    seedTree(store, 8);
    const memory = memoryOver(store);
    expect(() => memory.zoom(0, 4, 0, 3)).toThrow(/exceeds/);
    expect(() => memory.zoom(0, 1, 0, 2)).toThrow(RangeError);
    expect(() => memory.zoom(0, 8, 1, 2)).toThrow(RangeError);
    for (const depth of [0, 5, 1.5]) expect(() => memory.zoom(0, 8, 0, depth), `depth ${depth}`).toThrow(RangeError);
  });

  test("an invalid address names an address that works", async () => {
    const store = await openStore();
    seedTree(store, 8);
    const memory = memoryOver(store);
    // An odd id is not a line start: point at the aligned line and at the single message.
    expect(() => memory.zoom(3, 2)).toThrow("No line 3+2. Try zoom(2, 2) for the aligned line, or zoom(3, 1) for one message.");
    // Past the end: the last line of that length.
    expect(() => memory.zoom(20, 2)).toThrow(/Try zoom\(6, 2\)/);
    // Longer than the whole chat, and a non-power-of-two.
    expect(() => memory.zoom(16, 16)).toThrow("This chat holds 8 messages, fewer than 16; zoom(id, 1) opens one message.");
    expect(() => memory.zoom(0, 3)).toThrow("No line 0+3. n must be a power of two.");
    // A message id past the end points at the newest message.
    expect(() => memory.zoom(99, 1)).toThrow("Try zoom(7, 1) for the newest message.");
  });

  test("an unbuilt descendant throws the missing-line error", async () => {
    const store = await openStore();
    // The store will not save a parent without its children, so the nodes above an unbuilt one stay unbuilt too.
    seedTree(store, 8, (l, i) => (l === 1 && i === 3) || (l === 2 && i === 1) || l === 3 ? undefined : `L${l}N${i}`);
    const memory = memoryOver(store);
    // Depth 2 under line 0+8 reaches level-1 node 3, which is unbuilt.
    expect(() => memory.zoom(0, 8, 0, 2)).toThrow("No line 0+8.");
    // Line 0+4 needs only level-1 nodes 0 and 1, both built.
    expect(memory.zoom(0, 4, 0, 1).text).toBe("0+2|L1N0\n2+2|L1N1");
    // Line 4+4 needs only leaves 4..7, all built.
    expect(memory.zoom(4, 4, 0, 2).text).toBe("4+1|L0N4\n5+1|L0N5\n6+1|L0N6\n7+1|L0N7");
  });
});

describe("Memory.lineAt", () => {
  test("returns the built line flattened to one line; undefined for unbuilt or invalid addresses", async () => {
    const store = await openStore();
    // Level-2 (the whole 4-message line) stays unbuilt; its children are built.
    seedTree(store, 4, (l, i) => (l === 2 ? undefined : `first\nsecond ${l}-${i}`));
    const memory = memoryOver(store);
    expect(memory.lineAt(0, 2)).toEqual({ id: 0, n: 2, text: "first second 1-0" });
    expect(memory.lineAt(0, 4)).toBeUndefined();
    expect(memory.lineAt(2, 2)).toEqual({ id: 2, n: 2, text: "first second 1-1" });
    expect(memory.lineAt(0, 3)).toBeUndefined();
    expect(memory.lineAt(1, 2)).toBeUndefined();
    expect(memory.lineAt(4, 4)).toBeUndefined();
    expect(memory.lineAt(0, 0)).toBeUndefined();
  });
});

describe("Memory.search zero-hit word counts", () => {
  test("a multi-word query with no hit reports how many messages hold each word, under the same bounds", async () => {
    const store = await openStore();
    store.append("user", "deploy the staging box");
    store.append("talk", "staging port is 8443");
    store.append("talk", "the vault key rotates monthly");
    store.append("tool", 'zoom {"id":0,"n":1} staging');
    const memory = memoryOver(store);
    const result = memory.search("staging vault");
    expect(result.hits).toEqual([]);
    expect(result.termCounts).toEqual([
      { term: "staging", messages: 2 },
      { term: "vault", messages: 1 },
    ]);
    expect(memory.search("staging vault", { kind: "talk" }).termCounts).toEqual([
      { term: "staging", messages: 1 },
      { term: "vault", messages: 1 },
    ]);
    expect(memory.search("staging vault", { before: 2 }).termCounts).toEqual([
      { term: "staging", messages: 2 },
      { term: "vault", messages: 0 },
    ]);
  });

  test("a filter that hid every hit names the unbounded count of each masked word", async () => {
    const store = await openStore();
    store.append("user", "deploy the staging box");
    store.append("talk", "staging port is 8443");
    store.append("tool", 'bash {"command":"ls"}');
    const memory = memoryOver(store);
    // No message holds both words, and the only tool message holds neither: the tool filter hides both.
    expect(memory.search("staging port", { kind: "tool" })).toEqual({
      hits: [],
      next: null,
      termCounts: [
        { term: "staging", messages: 0 },
        { term: "port", messages: 0 },
      ],
      termCountsUnfiltered: [
        { term: "staging", messages: 2 },
        { term: "port", messages: 1 },
      ],
    });
    // A word absent everywhere is not reported as hidden.
    expect(memory.search("absent port", { kind: "tool" }).termCountsUnfiltered).toEqual([{ term: "port", messages: 1 }]);
    // Without a bound there is nothing hiding the hits, so no second count appears.
    expect(memory.search("absent port").termCountsUnfiltered).toBeUndefined();
  });

  test("words are counted once each, and a query with hits or a single distinct word carries no counts", async () => {
    const store = await openStore();
    store.append("talk", "alpha one");
    store.append("talk", "beta two");
    const memory = memoryOver(store);
    expect(memory.search("alpha beta").termCounts).toEqual([
      { term: "alpha", messages: 1 },
      { term: "beta", messages: 1 },
    ]);
    expect(memory.search("Alpha ALPHA missing").termCounts).toEqual([
      { term: "alpha", messages: 1 },
      { term: "missing", messages: 0 },
    ]);
    expect(memory.search("alpha one").termCounts).toBeUndefined();
    expect(memory.search("absent").termCounts).toBeUndefined();
    expect(memory.search("absent absent").termCounts).toBeUndefined();
  });
});

describe("Memory.zoom of a tool call", () => {
  test("a page names its explicitly linked result, but non-tool and summary pages do not", async () => {
    const store = await openStore();
    store.append("user", "run it");
    store.append("tool", 'bash {"command":"ls"}');
    store.append("echo", "a.txt", new Date(), { resultFor: 1 });
    store.append("talk", "done");
    const memory = memoryOver(store);
    expect(memory.zoom(1, 1).result).toBe(2);
    expect(memory.zoom(0, 1).result).toBeUndefined();
    expect(memory.zoom(2, 1).result).toBeUndefined();
    expect(memory.zoom(3, 1).result).toBeUndefined();
    saveText(store, 0, 0, "run it");
    saveText(store, 0, 1, "list files");
    expect(memory.zoom(0, 2).result).toBeUndefined();
  });

  test("multiple wait reports do not shift the following call result", async () => {
    const store = await openStore();
    store.append("tool", "wait {}");
    store.append("tool", 'read {"path":"a"}');
    store.append("work", "first report", new Date(), {
      resultFor: 0,
      work: { source: "task", completeness: "pointer-only" },
    });
    store.append("work", "second report", new Date(), {
      resultFor: 0,
      work: { source: "task", completeness: "pointer-only" },
    });
    store.append("echo", "contents of a", new Date(), { resultFor: 1 });
    const memory = memoryOver(store);
    expect(memory.zoom(0, 1).result).toBe(2);
    expect(memory.zoom(1, 1).result).toBe(4);
    saveText(store, 0, 0, "wait for reports");
    saveText(store, 0, 1, "read a");
    expect(memory.zoom(0, 2).result).toBeUndefined();
  });

  test("a wait echo remains the first linked row before multiple work reports", async () => {
    const store = await openStore();
    store.append("tool", "wait {}");
    store.append("tool", 'read {"path":"a"}');
    store.append("echo", "reports ready", new Date(), { resultFor: 0 });
    store.append("work", "first report", new Date(), {
      resultFor: 0,
      work: { source: "task", completeness: "pointer-only" },
    });
    store.append("work", "second report", new Date(), {
      resultFor: 0,
      work: { source: "task", completeness: "pointer-only" },
    });
    store.append("echo", "contents of a", new Date(), { resultFor: 1 });
    const memory = memoryOver(store);
    expect(memory.zoom(0, 1).result).toBe(2);
    expect(memory.zoom(1, 1).result).toBe(5);
  });

  test("out-of-order results and intervening messages retain explicit call identity", async () => {
    const store = await openStore();
    store.append("tool", 'read {"path":"a"}');
    store.append("tool", 'read {"path":"b"}');
    store.append("echo", "contents of b", new Date(), { resultFor: 1 });
    store.append("user", "continue");
    store.append("talk", "waiting for a");
    store.append("note", "a is pending");
    store.append("echo", "contents of a", new Date(), { resultFor: 0 });
    const memory = memoryOver(store);
    expect(memory.zoom(0, 1).result).toBe(6);
    expect(memory.zoom(1, 1).result).toBe(2);
  });

  test("a call whose result is not logged yet has no pointer, and a page of a longer call keeps it on every page", async () => {
    const store = await openStore();
    store.append("user", "go");
    store.append("tool", `bash ${JSON.stringify({ command: "x".repeat(40_000) })}`);
    const memory = memoryOver(store);
    expect(memory.zoom(1, 1).result).toBeUndefined();
    store.append("echo", "ok", new Date(), { resultFor: 1 });
    let page = memory.zoom(1, 1);
    expect(page.next).not.toBeNull();
    while (true) {
      expect(page.result).toBe(2);
      if (page.next === null) break;
      page = memory.zoom(1, 1, page.next);
    }
  });

  test("a call followed only by another call's result does not claim it", async () => {
    const store = await openStore();
    store.append("user", "go");
    store.append("tool", 'read {"path":"a"}');
    store.append("tool", 'read {"path":"b"}');
    store.append("echo", "contents of b", new Date(), { resultFor: 2 });
    const memory = memoryOver(store);
    expect(memory.zoom(1, 1).result).toBeUndefined();
    expect(memory.zoom(2, 1).result).toBe(3);
  });

  test("unbound legacy echoes and native work reports never imply a result", async () => {
    const store = await openStore();
    store.append("tool", 'read {"path":"a"}');
    store.append("echo", 'read {"path":"a"}');
    store.append("tool", "wait {}");
    store.append("work", "wait {}", new Date(), {
      work: { source: "async-result", completeness: "pointer-only", id: "job-1", name: "read a" },
    });
    const memory = memoryOver(store);
    expect(memory.zoom(0, 1).result).toBeUndefined();
    expect(memory.zoom(2, 1).result).toBeUndefined();
    expect(memory.zoom(1, 1).result).toBeUndefined();
    expect(memory.zoom(3, 1).result).toBeUndefined();
  });

  test("explicit result links survive closing and reopening the store", async () => {
    const store = await openStore();
    store.append("tool", "wait {}");
    store.append("tool", 'read {"path":"a"}');
    store.append("work", "first report", new Date(), {
      resultFor: 0,
      work: { source: "task", completeness: "pointer-only" },
    });
    store.append("work", "second report", new Date(), {
      resultFor: 0,
      work: { source: "task", completeness: "pointer-only" },
    });
    store.append("echo", "contents of a", new Date(), { resultFor: 1 });
    const memory = memoryOver(store);
    expect(memory.zoom(0, 1).result).toBe(2);
    expect(memory.zoom(1, 1).result).toBe(4);
    await memory.close();
    await store.close();
    const reopened = await Store.open(store.directory);
    cleanups.push(() => reopened.close());
    const reopenedMemory = memoryOver(reopened);
    expect(reopenedMemory.zoom(0, 1).result).toBe(2);
    expect(reopenedMemory.zoom(1, 1).result).toBe(4);
  });
});
