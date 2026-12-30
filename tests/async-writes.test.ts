import { describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJsonl, importHistoryAsync } from "../src/history.ts";
import { Memory } from "../src/memory.ts";
import { Store, nodeKey, type TreeNode } from "../src/store.ts";

type ViewSnapshot = Parameters<Store["saveView"]>[0];

function snapshotOf(length: number, parts: ReadonlyArray<readonly [number, number]>, compacting = false): ViewSnapshot {
  return { version: 2, length, parts, compacting, compactor: { length: 0, parts: [], compacting: false } };
}

function rawView(length: number): ViewSnapshot {
  return snapshotOf(length, Array.from({ length }, (_, i) => [0, i] as const));
}

function localDay(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

async function withDirectory(run: (root: string, directory: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "optchat-async-writes-"));
  try {
    await run(root, join(root, "chat"));
  } finally {
    await chmod(join(root, "chat"), 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

describe("Store asynchronous writes", () => {
  test("concurrent async appends keep FIFO ids and are durable once they resolve", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      const messages = await Promise.all(
        Array.from({ length: 5 }, (_, i) => store.appendAsync("user", `async ${i}`)),
      );
      expect(messages.map((message) => message.i)).toEqual([0, 1, 2, 3, 4]);
      expect(store.messages.map((message) => message.text)).toEqual(["async 0", "async 1", "async 2", "async 3", "async 4"]);
      await store.close();
      const reopened = await Store.open(directory);
      expect(reopened.messages.map((message) => message.text)).toEqual(["async 0", "async 1", "async 2", "async 3", "async 4"]);
      await reopened.close();
    });
  });

  test("async node writes share the FIFO with appends and are durable", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      await store.appendAsync("user", "first");
      const node: TreeNode = { l: 0, i: 0, text: "user: first", size: Buffer.byteLength("user: first", "utf8") };
      await Promise.all([store.appendAsync("talk", "second"), store.saveNodeAsync(node)]);
      await store.close();
      const reopened = await Store.open(directory);
      expect(reopened.nodes.get(nodeKey(0, 0))).toEqual(node);
      expect(reopened.messages.map((message) => message.text)).toEqual(["first", "second"]);
      await reopened.close();
    });
  });

  test("coalesced view saves persist the latest snapshot and resolve superseded waiters", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      await store.appendAsync("user", "a");
      await store.appendAsync("user", "b");
      const first = store.saveViewAsync(rawView(1));
      const second = store.saveViewAsync(rawView(2));
      await first;
      expect(store.viewSnapshot).toEqual(rawView(2));
      expect(JSON.parse(await readFile(join(directory, "view.json"), "utf8"))).toEqual(rawView(2));
      await second;
      await store.close();
      const reopened = await Store.open(directory);
      expect(reopened.viewSnapshot).toEqual(rawView(2));
      await reopened.close();
    });
  });

  test("close flushes an admitted view write before releasing the store", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      await store.appendAsync("user", "pending append");
      const view = store.saveViewAsync(rawView(1));
      await store.close();
      await view;
      const reopened = await Store.open(directory);
      expect(reopened.messages.map((message) => message.text)).toEqual(["pending append"]);
      expect(reopened.viewSnapshot).toEqual(rawView(1));
      await reopened.close();
    });
  });

  test("synchronous record and view writes fail closed after async writes start", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      await store.appendAsync("user", "async");
      expect(() => store.append("user", "sync")).toThrow("asynchronous writes");
      expect(() => store.saveView(rawView(1))).toThrow("asynchronous writes");
      expect(() => store.saveNode({ l: 0, i: 0, text: "x", size: 1 })).toThrow("asynchronous writes");
      await store.close();
    });
  });

  test("a failed async append fails the store closed and rejects later writes", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      // A directory where the daily log file belongs makes the first open fail.
      await mkdir(join(directory, "main", `${localDay(new Date())}.jsonl`));
      await expect(store.appendAsync("user", "first")).rejects.toThrow();
      await expect(store.appendAsync("user", "second")).rejects.toThrow("Store write or lock failed");
      await store.close();
    });
  });

  test("a failed async view write fails the store closed and rejects later writes", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      await store.appendAsync("user", "first");
      await chmod(directory, 0o500);
      try {
        await expect(store.saveViewAsync(rawView(1))).rejects.toThrow();
        await expect(store.appendAsync("user", "second")).rejects.toThrow("Store write or lock failed");
      } finally {
        await chmod(directory, 0o700);
      }
      await store.close();
    });
  });
});

describe("Store observer", () => {
  function eventsOf(store: Store): unknown[] {
    const events: unknown[] = [];
    store.setObserver((event) => events.push(event));
    return events;
  }

  test("a failed async record write is reported once, without a path or record text", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      const events = eventsOf(store);
      await mkdir(join(directory, "main", `${localDay(new Date())}.jsonl`));
      const outcomes = await Promise.allSettled([store.appendAsync("user", "private first"), store.appendAsync("user", "private queued")]);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
      expect(events).toEqual([{ type: "write-failure", phase: "record", stream: "main", error: expect.stringMatching(/^EISDIR\b[^/]*$/) }]);
      expect(JSON.stringify(events)).not.toContain("private");
      await store.close();
    });
  });

  test("a failed async node write names the tree stream", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      const events = eventsOf(store);
      await store.appendAsync("user", "first");
      await mkdir(join(directory, "tree", `${localDay(new Date())}.jsonl`));
      const text = "private summary";
      await expect(store.saveNodeAsync({ l: 0, i: 0, text, size: Buffer.byteLength(text, "utf8") })).rejects.toMatchObject({ code: "EISDIR" });
      expect(events).toEqual([{ type: "write-failure", phase: "record", stream: "tree", error: expect.stringMatching(/^EISDIR\b[^/]*$/) }]);
      await store.close();
    });
  });

  test.skipIf(process.getuid?.() === 0)("a failed async view write is reported without a path", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      const events = eventsOf(store);
      await store.appendAsync("user", "first");
      await chmod(directory, 0o500);
      try {
        await expect(store.saveViewAsync(rawView(1))).rejects.toThrow();
      } finally {
        await chmod(directory, 0o700);
      }
      expect(events).toEqual([{ type: "write-failure", phase: "view", stream: null, error: expect.stringMatching(/^EACCES\b[^/]*$/) }]);
      await store.close();
    });
  });

  test("close reports once what was unfinished when it began", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      const events = eventsOf(store);
      const writes = [store.appendAsync("user", "private a"), store.appendAsync("talk", "private b"), store.saveViewAsync(rawView(2))];
      await Promise.all([store.close(), store.close()]);
      await Promise.all(writes);
      await store.close();
      expect(events).toEqual([{ type: "close", close: "close", pendingRecords: 2, pendingViews: 1, waitedMs: expect.any(Number), errors: 0 }]);
    });
  });

  test("settled writes are not counted as unfinished", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      const events = eventsOf(store);
      await store.appendAsync("user", "first");
      await store.saveViewAsync(rawView(1));
      await store.close();
      expect(events).toEqual([{ type: "close", close: "close", pendingRecords: 0, pendingViews: 0, waitedMs: expect.any(Number), errors: 0 }]);
    });
  });

  test("archive reports its drain while the directory still has its name", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      store.setObserver((event, sidecarPath) => appendFileSync(sidecarPath("events.log"), `${JSON.stringify(event)}\n`));
      const write = store.appendAsync("user", "first");
      const archive = await store.archive(new Date());
      await write;
      await store.close();
      const lines = (await readFile(join(archive, "events.log"), "utf8")).trim().split("\n");
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        { type: "close", close: "archive", pendingRecords: 1, pendingViews: 0, waitedMs: expect.any(Number), errors: 0 },
      ]);
    });
  });

  test("the observer's paths follow the held directory, not whatever took its old name", async () => {
    await withDirectory(async (root, directory) => {
      const store = await Store.open(directory);
      store.setObserver((event, sidecarPath) => appendFileSync(sidecarPath("events.log"), `${event.type}\n`));
      await store.appendAsync("user", "first");
      const moved = join(root, "moved");
      await rename(directory, moved);
      await mkdir(directory, { mode: 0o700 });
      await store.close();
      expect(await readdir(directory)).toEqual([]);
      expect(await readFile(join(moved, "events.log"), "utf8")).toBe("close\n");
    });
  });

  test("a store with only synchronous writes reports no close", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      const events = eventsOf(store);
      store.append("user", "sync");
      store.saveView(rawView(1));
      await store.close();
      expect(events).toEqual([]);
    });
  });

  test("a throwing observer changes neither the write error nor the close", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      let calls = 0;
      store.setObserver(() => {
        calls++;
        throw new Error("observer failed");
      });
      const blocked = join(directory, "main", `${localDay(new Date())}.jsonl`);
      await mkdir(blocked);
      await expect(store.appendAsync("user", "first")).rejects.toMatchObject({ code: "EISDIR" });
      await expect(store.appendAsync("user", "second")).rejects.toThrow("Store write or lock failed");
      await store.close();
      expect(calls).toBe(2);
      // The lease was released: the directory opens again.
      await rm(blocked, { recursive: true });
      await (await Store.open(directory)).close();
    });
  });
});

describe("Memory asynchronous writes", () => {
  test("appendAsync persists messages and their view snapshot, and background nodes use the async path", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      const memory = new Memory(store, async () => "summary", { nodeBytes: 16, jobs: 1, report: () => {} });
      const first = await memory.appendAsync("user", "hello async");
      const second = await memory.appendAsync("talk", "reply async");
      expect([first.i, second.i]).toEqual([0, 1]);
      await memory.close();
      await store.close();
      const reopened = await Store.open(directory);
      expect(reopened.messages.map((message) => message.text)).toEqual(["hello async", "reply async"]);
      expect(reopened.viewSnapshot).toMatchObject({ version: 2, length: 2 });
      await reopened.close();
    });
  });

  test("importHistoryAsync appends through the async path", async () => {
    await withDirectory(async (_root, directory) => {
      const store = await Store.open(directory);
      const memory = new Memory(store, async () => "summary", { jobs: 1, report: () => {} });
      await memory.appendAsync("user", "imported note");
      const exported = exportJsonl(memory);
      expect(await importHistoryAsync(memory, exported)).toBe(1);
      expect(store.messages.map((message) => message.text)).toEqual(["imported note", "imported note"]);
      await memory.close();
      await store.close();
    });
  });
});
