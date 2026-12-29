import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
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
