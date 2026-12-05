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

  test("finds only store directories under the roots, with their size and newest write; a bound filters by age", async () => {
    const dirs = storeRoots(agentOf());
    const old = makeStore(dirs[0]!, "chat-old", 60);
    const fresh = makeStore(dirs[1]!, "repo-abc", 1);
    makeStranger(dirs[0]!, "not-a-store");

    const all = await findStores(dirs);
    expect(all.map((entry) => entry.path).sort()).toEqual([old, fresh].sort());
    expect(all.find((entry) => entry.path === old)!.archived).toBe(false);

    const stale = await findStores(dirs, Date.now() - 30 * 24 * 60 * 60 * 1000);
    expect(stale.map((entry) => entry.path)).toEqual([old]);
  });

  test("an archive is marked archived, and a missing root is simply empty", async () => {
    const dirs = storeRoots(agentOf());
    makeStore(dirs[0]!, "chat.20261013T081500Z", 40);
    const found = await findStores([dirs[0]!, join(agentOf(), "absent")]);
    expect(found).toHaveLength(1);
    expect(found[0]!.archived).toBe(true);
  });
});

describe("pruneStores", () => {
  test("lists without deleting, keeps the live and current stores, and deletes only the rest with remove", async () => {
    const dirs = storeRoots(makeAgent());
    const stale = makeStore(dirs[0]!, "chat-stale", 60);
    const held = makeStore(dirs[0]!, "chat-held", 60);
    const current = makeStore(dirs[1]!, "repo-current", 60);
    const lease = await holdLease(held);
    try {
      const listing = await pruneStores(dirs, { days: 30, remove: false, keep: current });
      expect(listing.map((entry) => [entry.path, entry.kept])).toEqual(expect.arrayContaining([
        [stale, "listed"],
        [held, "live"],
        [current, "current"],
      ]));
      expect(existsSync(stale)).toBe(true);

      const removed = await pruneStores(dirs, { days: 30, remove: true, keep: current });
      expect(removed.find((entry) => entry.path === stale)!.kept).toBeUndefined();
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(held)).toBe(true);
      expect(existsSync(current)).toBe(true);
    } finally {
      await lease.stop();
    }
    // Once the writer stops, the held store is stale too and is removed.
    expect((await pruneStores(dirs, { days: 30, remove: true, keep: current })).find((entry) => entry.path === held)!.kept).toBeUndefined();
    expect(existsSync(held)).toBe(false);
  });

  test("a store younger than the bound is left alone", async () => {
    const dirs = storeRoots(makeAgent());
    const fresh = makeStore(dirs[0]!, "chat-fresh", 2);
    expect(await pruneStores(dirs, { days: 30, remove: true, keep: "" })).toEqual([]);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe("/optchat prune", () => {
  test("lists stale stores under the agent directory, refuses a bad argument, and deletes only with --delete", async () => {
    // The fake host's agent directory is its store directory, so its store roots live inside it.
    const agent = mkdtempSync(join(tmpdir(), "optchat-prune-cmd-"));
    roots.push(agent);
    const dirs = storeRoots(agent);
    for (const dir of dirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stale = makeStore(dirs[0]!, "chat-stale", 60);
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
