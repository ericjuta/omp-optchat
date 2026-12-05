/**
 * `/optchat prune`: it lists stores and archives under the OMP agent directory whose newest write is older than N
 * days, deletes one only with `--delete`, and never touches a store a live writer holds or this session owns.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOptChat } from "../src/index.ts";
import { findStores, pruneStores, storeRoots } from "../src/prune.ts";
import { openFakeHost, type FakeHost } from "./helpers/fake-host.ts";
import { ALL_GATES_OFF, SMALL_NODES } from "./helpers/system1-chat.ts";

const roots: string[] = [];
const hosts: FakeHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fake store directory: a `main` log plus a sidecar, with an mtime `daysAgo` days in the past. */
function makeStore(root: string, name: string, daysAgo: number, bytes = 2048): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, "main"), "x".repeat(bytes));
  writeFileSync(join(path, "metrics.jsonl"), "y".repeat(16));
  const when = (Date.now() - daysAgo * 24 * 60 * 60 * 1000) / 1000;
  utimesSync(path, when, when);
  utimesSync(join(path, "main"), when, when);
  utimesSync(join(path, "metrics.jsonl"), when, when);
  return path;
}

/** A non-store directory under the roots: no `main` log, so prune never sizes or removes it. */
function makeStranger(root: string, name: string): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, "notes.txt"), "keep me");
  return path;
}

/** Holds a store's lease socket the way a live second writer does, until stopped. */
async function holdLease(path: string): Promise<{ stop(): Promise<void> }> {
  const info = statSync(path, { bigint: true });
  const key = `\0omp-optchat-${createHash("sha256").update(`${info.dev}:${info.ino}`).digest("hex")}`;
  const server: Server = createServer((socket) => socket.destroy());
  const ready = Promise.withResolvers<void>();
  server.once("listening", ready.resolve);
  server.listen({ path: key, exclusive: true, backlog: 1 });
  await ready.promise;
  return {
    stop: () => {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      return closed.promise;
    },
  };
}

/** An OMP agent directory with the three store roots created. */
function makeAgent(): string {
  const agent = mkdtempSync(join(tmpdir(), "optchat-prune-agent-"));
  roots.push(agent);
  for (const dir of storeRoots(agent)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return agent;
}

describe("findStores", () => {
  let agent = "";
  beforeEach(() => {
    agent = makeAgent();
  });
  const agentOf = (): string => agent;

  test("finds worktree and directory stores, with their size and newest write; a bound filters by age", async () => {
    const [defaultStore, worktrees, dirs] = storeRoots(agentOf());
    const old = makeStore(worktrees!, "chat-old", 60);
    const fresh = makeStore(dirs!, "repo-abc", 1);
    makeStranger(worktrees!, "not-a-store");
    expect(defaultStore).toBe(join(agentOf(), "optchat"));

    const all = await findStores(agentOf());
    expect(all.map((entry) => entry.path).sort()).toEqual([old, fresh].sort());
    expect(all.find((entry) => entry.path === old)!.archived).toBe(false);

    const stale = await findStores(agentOf(), Date.now() - 30 * 24 * 60 * 60 * 1000);
    expect(stale.map((entry) => entry.path)).toEqual([old]);
  });

  test("the default store and the archives beside it are listed too", async () => {
    // `optchat` is the default store itself, so `/optchat new` archives it to `optchat.<stamp>` in the agent directory.
    const live = makeStore(agentOf(), "optchat", 60, 4096);
    const older = makeStore(agentOf(), "optchat.20261013T081500Z", 90);
    const again = makeStore(agentOf(), "optchat.20261013T081500Z-2", 120);
    makeStranger(agentOf(), "optchat-notes");
    makeStranger(agentOf(), "optchat-dirs");

    const found = await findStores(agentOf());
    expect(found.map((entry) => entry.path).sort()).toEqual([live, older, again].sort());
    expect(found.find((entry) => entry.path === older)!.archived).toBe(true);
    expect(found.find((entry) => entry.path === again)!.archived).toBe(true);
    expect(found.find((entry) => entry.path === live)!.archived).toBe(false);
  });

  test("a store's size counts the files in its stream directories, and nothing nested deeper than one level", async () => {
    const store = join(storeRoots(agentOf())[1]!, "chat-streams");
    // A real store keeps `main/`, `tree/` and `images/` as directories, each holding its own files.
    for (const name of ["main", "tree", "images"]) mkdirSync(join(store, name), { recursive: true, mode: 0o700 });
    mkdirSync(join(store, "tree", "nested"), { recursive: true, mode: 0o700 });
    writeFileSync(join(store, "main", "2026-01-01.jsonl"), "a".repeat(3000));
    writeFileSync(join(store, "tree", "2026-01-01.jsonl"), "b".repeat(2000));
    writeFileSync(join(store, "images", "x.png"), "c".repeat(1000));
    writeFileSync(join(store, "view.json"), "d".repeat(40));
    writeFileSync(join(store, "tree", "nested", "stranger"), "e".repeat(999_999));

    const [entry] = await findStores(agentOf());
    expect(entry!.bytes).toBe(3000 + 2000 + 1000 + 40);
  });

  test("a missing agent directory is simply empty", async () => {
    expect(await findStores(join(agentOf(), "absent"))).toEqual([]);
  });
});

describe("pruneStores", () => {
  test("lists without deleting, keeps the live and current stores, and deletes only the rest with remove", async () => {
    const agent = makeAgent();
    const dirs = storeRoots(agent);
    const stale = makeStore(dirs[1]!, "chat-stale", 60);
    const held = makeStore(dirs[1]!, "chat-held", 60);
    const current = makeStore(dirs[2]!, "repo-current", 60);
    const lease = await holdLease(held);
    try {
      const listing = await pruneStores(agent, { days: 30, remove: false, keep: current });
      expect(listing.map((entry) => [entry.path, entry.kept])).toEqual(expect.arrayContaining([
        [stale, "listed"],
        [held, "live"],
        [current, "current"],
      ]));
      expect(existsSync(stale)).toBe(true);

      const removed = await pruneStores(agent, { days: 30, remove: true, keep: current });
      expect(removed.find((entry) => entry.path === stale)!.kept).toBeUndefined();
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(held)).toBe(true);
      expect(existsSync(current)).toBe(true);
    } finally {
      await lease.stop();
    }
    // Once the writer stops, the held store is stale too and is removed.
    expect((await pruneStores(agent, { days: 30, remove: true, keep: current })).find((entry) => entry.path === held)!.kept).toBeUndefined();
    expect(existsSync(held)).toBe(false);
    expect(existsSync(current)).toBe(true);
  });

  test("a stale default store is kept when it is this session's, and removed otherwise", async () => {
    const agent = makeAgent();
    const store = makeStore(agent, "optchat", 60);
    const archive = makeStore(agent, "optchat.20261013T081500Z", 60);

    const kept = await pruneStores(agent, { days: 30, remove: true, keep: store });
    expect(kept.find((entry) => entry.path === store)!.kept).toBe("current");
    expect(existsSync(store)).toBe(true);
    expect(existsSync(archive)).toBe(false);

    const removed = await pruneStores(agent, { days: 30, remove: true, keep: "" });
    expect(removed.find((entry) => entry.path === store)!.kept).toBeUndefined();
    expect(existsSync(store)).toBe(false);
  });

  test("a store younger than the bound is left alone", async () => {
    const dirs = storeRoots(makeAgent());
    const fresh = makeStore(dirs[1]!, "chat-fresh", 2);
    expect(await pruneStores(join(dirs[1]!, "..", ".."), { days: 30, remove: true, keep: "" })).toEqual([]);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe("/optchat prune", () => {
  test("lists stale stores under the agent directory, refuses a bad argument, and deletes only with --delete", async () => {
    const agent = mkdtempSync(join(tmpdir(), "optchat-prune-cmd-"));
    roots.push(agent);
    const dirs = storeRoots(agent);
    for (const dir of dirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stale = makeStore(dirs[1]!, "chat-stale", 60);
    const host = await openFakeHost(createOptChat(), {
      directory: agent,
      flags: { ...ALL_GATES_OFF, ...SMALL_NODES },
    });
    hosts.push(host);

    const listed = (await host.command("prune")).at(-1)?.message ?? "";
    expect(listed).toContain("1 items older than 30 days");
    expect(listed).toContain("Nothing was removed; add --delete.");
    expect(listed).toContain(stale);
    expect(existsSync(stale)).toBe(true);

    // A bad argument is reported as an error notice, never silently accepted as a listing.
    for (const bad of ["prune --days 0", "prune --bogus", "prune --days"]) {
      const answer = await host.command(bad);
      expect(answer.at(-1)?.type).toBe("error");
      expect(answer.at(-1)?.message).toContain("usage: /optchat prune");
    }

    const deleted = (await host.command("prune --days 30 --delete")).at(-1)?.message ?? "";
    expect(deleted).toContain("1 of 1 items older than 30 days removed");
    expect(existsSync(stale)).toBe(false);
  });
});
