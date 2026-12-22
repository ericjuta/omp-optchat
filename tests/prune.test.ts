/** All stores, including those opened by child writers, live in disposable roots. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { defaultStoreDirectory, fallbackStoreDirectory } from "../src/config.ts";
import { createOptChat } from "../src/index.ts";
import * as native from "../src/prune-fs.ts";
import { findStores, pruneStores, storeBytesLabel, storeRoots } from "../src/prune.ts";
import * as stores from "../src/store.ts";
import { Store } from "../src/store.ts";
import { openFakeHost } from "./helpers/fake-host.ts";
import { ALL_GATES_OFF, SMALL_NODES } from "./helpers/system1-chat.ts";

const roots: string[] = [];
const old = new Date("2020-01-01T00:00:00Z");
const stamp = "20240229T081500Z";
const deletion = { days: 30, remove: true, keep: "" };
const key = (slug: string) => `${slug}-0123456789abcdef`;

function makeAgent(): string {
  const agent = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "optchat-prune-")));
  roots.push(agent);
  for (const dir of storeRoots(agent).slice(1)) fs.mkdirSync(dir, { mode: 0o700 });
  return agent;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function backdate(path: string): void {
  if (fs.lstatSync(path).isDirectory()) {
    for (const name of fs.readdirSync(path)) backdate(join(path, name));
  }
  if (!fs.lstatSync(path).isSymbolicLink()) fs.utimesSync(path, old, old);
}

async function seed(path: string): Promise<string> {
  const store = await Store.open(path);
  try { store.append("user", "keep this history"); } finally { await store.close(); }
  backdate(path);
  return path;
}

const log = (path: string) => join(path, "main", fs.readdirSync(join(path, "main"))[0]!);
const contents = (path: string) => fs.readFileSync(log(path), "utf8");

function mockMountInfo(override: (path: string) => string | undefined) {
  const read = fs.readFileSync;
  return spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
    const match = /^\/proc\/self\/fdinfo\/(\d+)$/.exec(String(args[0]));
    if (match) {
      const info = override(fs.readlinkSync(`/proc/self/fd/${match[1]}`));
      if (info !== undefined) return info;
    }
    return read(...args);
  }) as typeof read);
}

/** Use the verifier's real Store writer, including its pre-acquisition descriptor barrier. */
async function writer() {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../scripts/verify-store-lease/child.ts")], {
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  let pending = "";
  async function reply() {
    while (!pending.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Writer exited without a result");
      pending += Buffer.from(value).toString();
    }
    const end = pending.indexOf("\n");
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    return JSON.parse(line) as { event: string; ok?: boolean; i?: number };
  }
  async function call(command: Record<string, string>) {
    child.stdin.write(`${JSON.stringify(command)}\n`);
    await child.stdin.flush();
    return reply();
  }
  async function stop() {
    child.kill("SIGKILL");
    await child.exited;
  }
  try {
    expect((await reply()).event).toBe("ready");
    return { call, reply, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** A synchronous contender so the parent's real lease stays in exactly the phase under test. */
function compete(dir: string): string {
  const result = Bun.spawnSync([process.execPath, "-e", `
    import { Store } from ${JSON.stringify(join(import.meta.dir, "../src/store.ts"))};
    try {
      const store = await Store.open(${JSON.stringify(dir)});
      store.append("user", "replacement writer");
      await store.close();
      console.log("opened");
    } catch (e) { console.log(e.name); }
  `], { stdin: "ignore" });
  return result.stdout.toString().trim();
}

describe("recognizing OptChat stores", () => {
  test("generated names, real archive collisions, all streams and sidecars count, with no startup repair", async () => {
    const agent = makeAgent();
    const [global, trees, dirs] = storeRoots(agent);
    expect([global, trees, dirs]).toEqual(["optchat", "optchat-worktrees", "optchat-dirs"].map((n) => join(agent, n)));
    const repo = join(agent, "Example.Repo 1");
    fs.mkdirSync(join(repo, ".git"), { recursive: true });
    const worktree = defaultStoreDirectory(agent, repo);
    const fallback = fallbackStoreDirectory(agent, agent);
    const expected: string[] = [];
    for (const path of [global!, worktree, fallback]) {
      for (const suffix of ["", "-2"]) {
        const store = await Store.open(path);
        store.append("user", "old archive");
        const archive = await store.archive(new Date("2024-02-29T08:15:00Z"));
        expect(archive).toBe(`${path}.${stamp}${suffix}`);
        backdate(archive);
        expected.push(archive);
      }
      expected.push(await seed(path));
    }
    const files = ["ledger.jsonl", "metrics.jsonl", "view.json", `.view-${randomUUID()}.tmp`,
      "tree/2024-02-29.jsonl", `images/${"a".repeat(64)}`, `images/.image-${randomUUID()}.tmp`];
    for (const name of files) fs.writeFileSync(join(worktree, name), "12345", { mode: 0o600 });
    fs.appendFileSync(log(worktree), "torn");
    fs.chmodSync(log(worktree), 0o644);
    backdate(worktree);
    const all = await findStores(agent);
    expect(all.map((entry) => entry.path).sort()).toEqual(expected.sort());
    expect(all.filter((entry) => entry.archived)).toHaveLength(6);
    expect(all[0]).toMatchObject({ path: worktree, archived: false, live: false, newest: old.getTime(),
      bytes: fs.statSync(log(worktree)).size + 5 * files.length });
    expect((await pruneStores(agent, { ...deletion, remove: false })).every((e) => e.kept === "listed")).toBe(true);
    expect(contents(worktree).endsWith("torn")).toBe(true);
    expect(fs.statSync(log(worktree)).mode & 0o777).toBe(0o644);
    for (const name of files) expect(fs.readFileSync(join(worktree, name), "utf8")).toBe("12345");
    expect((await pruneStores(agent, deletion)).map((e) => e.path).sort()).toEqual(expected);
    for (const path of expected) expect(fs.existsSync(path)).toBe(false);
    expect(await findStores(join(agent, "missing"))).toEqual([]);
    expect(fs.existsSync(join(agent, "missing"))).toBe(false);
  });

  test("archive age starts at the UTC rename stamp unless a file is newer", async () => {
    const agent = makeAgent();
    const path = join(agent, "optchat");
    const now = new Date();
    now.setUTCMilliseconds(0);
    const then = new Date("2024-02-29T08:15:00Z");
    async function archive(at: Date) {
      await seed(path);
      const store = await Store.open(path);
      return store.archive(at);
    }
    const recent = await archive(now);
    const earlier = await archive(then);
    const all = await findStores(agent);
    expect(all.find((e) => e.path === recent)?.newest).toBe(now.getTime());
    expect(all.find((e) => e.path === earlier)?.newest).toBe(then.getTime());
    const listed = await pruneStores(agent, { ...deletion, remove: false, now: now.getTime() });
    expect(listed.map((e) => e.path)).toEqual([earlier]);
    fs.utimesSync(log(earlier), now, now);
    expect((await findStores(agent)).find((e) => e.path === earlier)?.newest).toBe(now.getTime());
    expect(await pruneStores(agent, deletion)).toEqual([]);
    expect(contents(recent)).toContain("keep this history");
  });

  test("unrelated names are not candidates even with a real store inside", async () => {
    const agent = makeAgent();
    const [, trees, dirs] = storeRoots(agent);
    const invalid = [
      ...["optchat.other.", "optchat..", "optchat-notes.", "optchat-dirs."].map((prefix) => join(agent, prefix + stamp)),
      ...["20230229T000000Z", "20240101T240000Z", "20240101T000060Z", `${stamp}-0`, `${stamp}-1`, `${stamp}-02`,
        `${stamp}-2.bak`, `${stamp}.${stamp}`, `${stamp}-9999999999999999999`].map((s) => join(agent, `optchat.${s}`)),
      ...["stranger", "optchat", `optchat.${stamp}`, "repo-abc", "repo-0123456789abcdeF", key(""), key("x".repeat(41)),
        key("Repo"), key("a b"), `${key("repo")}.extra.${stamp}`, `${key("repo")}.${stamp}-1`].map((s) => join(trees!, s)),
      join(dirs!, "optchat"), join(dirs!, `other.${stamp}`), join(agent, key("repo")),
    ];
    for (const path of invalid) await seed(path);
    expect(await findStores(agent)).toEqual([]);
    expect(await pruneStores(agent, deletion)).toEqual([]);
    for (const path of invalid) expect(contents(path)).toContain("keep this history");
  });

  test("a standard layout with unrelated data is not proof of an OptChat log", async () => {
    const agent = makeAgent();
    const path = join(agent, "optchat");
    for (const name of ["main", "tree", "images"]) fs.mkdirSync(join(path, name), { recursive: true, mode: 0o700 });
    const file = join(path, "main", "2020-01-01.jsonl");
    fs.writeFileSync(file, '{"owner":"another application"}\n', { mode: 0o600 });
    backdate(path);
    expect(await findStores(agent)).toEqual([]);
    expect(await pruneStores(agent, deletion)).toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
  });

  test("identification reads a long first message but requires a newline within 8 MiB", async () => {
    const agent = makeAgent();
    const long = await seed(join(agent, "optchat"));
    const over = await seed(join(storeRoots(agent)[1]!, key("over")));
    const text = "x".repeat(100_000);
    const row = JSON.stringify({ i: 0, kind: "user", text, size: text.length + 6, date: old.toISOString() });
    fs.writeFileSync(log(long), `${row}\n`);
    // Valid JSON if read without a limit. Its first newline is one byte too late.
    fs.writeFileSync(log(over), `${row.padEnd(8 * 1024 * 1024)}\n`);
    backdate(long);
    backdate(over);
    expect((await findStores(agent)).map((e) => e.path)).toEqual([long]);
    expect((await pruneStores(agent, deletion)).map((e) => e.path)).toEqual([long]);
    expect(fs.statSync(log(over)).size).toBe(8 * 1024 * 1024 + 1);
  });

  test("missing streams, unexpected entries, wrong types, hard links and symlinks reject the whole candidate", async () => {
    const agent = makeAgent();
    const [global, trees, dirs] = storeRoots(agent);
    const outside = await seed(join(agent, "unrelated"));
    fs.symlinkSync(outside, global!);
    fs.rmdirSync(dirs!);
    fs.mkdirSync(join(agent, "elsewhere"));
    fs.symlinkSync(join(agent, "elsewhere"), dirs!);
    const indirect = await seed(join(agent, "elsewhere", key("chat")));
    const bad: Array<(p: string) => void> = [
      (p) => fs.rmdirSync(join(p, "tree")),
      (p) => fs.rmdirSync(join(p, "images")),
      (p) => fs.writeFileSync(join(p, "notes.txt"), "private"),
      (p) => fs.writeFileSync(join(p, ".view-not-a-uuid.tmp"), "x"),
      (p) => fs.writeFileSync(join(p, "main", "2023-02-29.jsonl"), "x"),
      (p) => fs.writeFileSync(join(p, "tree", "old.log"), "x"),
      (p) => fs.writeFileSync(join(p, "images", "x.png"), "x"),
      (p) => fs.mkdirSync(join(p, "ledger.jsonl")),
      (p) => fs.mkdirSync(join(p, "tree", "2025-01-01.jsonl")),
      (p) => fs.linkSync(log(outside), join(p, "metrics.jsonl")),
      (p) => fs.symlinkSync(log(outside), join(p, "view.json")),
      (p) => fs.symlinkSync(log(outside), join(p, "tree", "2025-01-01.jsonl")),
      (p) => fs.symlinkSync("missing", join(p, "images", "a".repeat(64))),
      (p) => { fs.rmdirSync(join(p, "tree")); fs.symlinkSync(join(outside, "tree"), join(p, "tree")); },
    ];
    for (const [i, change] of bad.entries()) {
      const path = await seed(join(trees!, key(`repo-${i}`)));
      change(path);
      backdate(path);
    }
    const fake = join(trees!, key("fake"));
    fs.mkdirSync(fake);
    fs.writeFileSync(join(fake, "main"), "not a stream");
    backdate(fake);
    fs.symlinkSync(outside, join(trees!, key("alias")));
    expect(await findStores(agent)).toEqual([]);
    expect(await pruneStores(agent, deletion)).toEqual([]);
    expect(fs.readdirSync(trees!)).toHaveLength(bad.length + 2);
    expect(contents(indirect)).toContain("keep this history");
    expect(contents(outside)).toContain("keep this history");
    expect(fs.lstatSync(global!).isSymbolicLink()).toBe(true);
  });

  test.skipIf(process.platform !== "linux")("an unreadable agent mount is an error even without candidates", async () => {
    const agent = makeAgent();
    const spy = mockMountInfo((path) => path === agent ? "no mount identity\n" : undefined);
    try {
      await expect(findStores(agent)).rejects.toThrow(/mount identity.*agent directory/);
      await expect(pruneStores(agent, deletion)).rejects.toThrow(/mount identity.*agent directory/);
    } finally { spy.mockRestore(); }
  });

  test.skipIf(process.platform !== "linux")("a different child mount stops removal before any unlink", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    let injected = false;
    const spy = mockMountInfo((child) => {
      if (basename(child) !== "tree") return;
      injected = true;
      return "mnt_id:\t999999999999\n";
    });
    const unlink = spyOn(native, "removeChild");
    try {
      expect(await pruneStores(agent, deletion)).toEqual([]);
      expect(injected).toBe(true);
      expect(unlink).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); unlink.mockRestore(); }
    expect(contents(path)).toContain("keep this history");
  });

  test("a metadata error is not an absent entry, and no inspection creates a missing store", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const file = log(path);
    const read = fs.lstatSync;
    let failed = false;
    const spy = spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options: { bigint: true }) => {
      if (String(name) === file) { failed = true; throw new Error("simulated EIO"); }
      return read(name, options);
    }) as typeof fs.lstatSync);
    try {
      expect(await pruneStores(agent, deletion)).toEqual([]);
      expect(failed).toBe(true);
    } finally { spy.mockRestore(); }
    expect(contents(path)).toContain("keep this history");
    expect(await pruneStores(join(agent, "absent"), deletion)).toEqual([]);
    expect(fs.existsSync(join(agent, "absent"))).toBe(false);
  });
});

describe("prune admission and removal", () => {
  test("strict cutoff includes directories and files; only boolean true permits removal", async () => {
    expect(storeBytesLabel(0)).toBe("0 KB");
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    expect(await findStores(agent, old.getTime())).toEqual([]);
    expect(await findStores(agent, old.getTime() + 1)).toHaveLength(1);
    for (const name of [path, join(path, "images"), log(path)]) {
      fs.utimesSync(name, new Date(), new Date());
      expect(await pruneStores(agent, deletion)).toEqual([]);
      backdate(path);
    }
    for (const days of [0, -1, NaN, Infinity]) expect(await pruneStores(agent, { ...deletion, days })).toEqual([]);
    expect((await pruneStores(agent, { ...deletion, remove: "true" as unknown as boolean }))[0]?.kept).toBe("listed");
    expect(contents(path)).toContain("keep this history");
  });

  test("current exclusion follows aliases and fails closed on unknown identity, even without an active lease", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const alias = join(agent, "other-name");
    fs.symlinkSync(path, alias);
    for (const keep of [path, alias, `${alias}/.`]) {
      expect((await pruneStores(agent, { ...deletion, keep }))[0]?.kept).toBe("current");
    }
    expect(await pruneStores(agent, { ...deletion, keep: join(agent, "unknown") })).toEqual([]);
    const aliasAgent = join(agent, "agent-link");
    fs.symlinkSync(agent, aliasAgent);
    // A symlinked agent directory is resolved once. Results name the real path.
    expect((await pruneStores(aliasAgent, { ...deletion, remove: false })).map((entry) => entry.path)).toEqual([path]);
    expect(contents(path)).toContain("keep this history");
  });

  test("listing lets a second process open during identification and reports a held store as live", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const listing = { ...deletion, remove: false };
    const lease = spyOn(stores, "withStoreLease");
    const first = stores.startsWithMessage;
    let contender: string | undefined;
    const reading = spyOn(stores, "startsWithMessage").mockImplementation((fd) => {
      contender ??= compete(path);
      return first(fd);
    });
    try {
      // The contender appends, so the candidate can change during this scan.
      await pruneStores(agent, listing);
      expect(contender).toBe("opened");
      expect(contents(path)).toContain("replacement writer");
      const held = await Store.open(path);
      try {
        backdate(path);
        expect((await findStores(agent))[0]?.live).toBe(true);
        expect((await pruneStores(agent, listing))[0]?.kept).toBe("live");
      } finally { await held.close(); }
      if (process.platform === "linux") expect(lease).not.toHaveBeenCalled();
    } finally { reading.mockRestore(); lease.mockRestore(); }
  }, 20_000);

  test.skipIf(process.platform !== "linux")("an unknown lease probe omits the candidate", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const probe = spyOn(stores, "probeStoreLease").mockResolvedValue("unknown");
    try {
      expect(await findStores(agent)).toEqual([]);
      expect(await pruneStores(agent, { ...deletion, remove: false })).toEqual([]);
    } finally { probe.mockRestore(); }
    expect(contents(path)).toContain("keep this history");
  });

  test.skipIf(process.platform !== "linux")("a live lease is never unknown, even when its reset beats the connection", async () => {
    const path = await seed(join(makeAgent(), "optchat"));
    const child = await writer();
    const fd = fs.openSync(path, "r");
    try {
      expect((await child.call({ cmd: "open", dir: path })).ok).toBe(true);
      const seen = new Set<string>();
      // The listener's reset won this race in 1 to 13 of 100 probes.
      for (let i = 0; i < 500; i++) seen.add(await stores.probeStoreLease(fd));
      expect([...seen]).toEqual(["held"]);
      expect((await child.call({ cmd: "close" })).ok).toBe(true);
      expect(await stores.probeStoreLease(fd)).toBe("free");
    } finally {
      fs.closeSync(fd);
      await child.stop();
    }
  }, 20_000);

  test("real child writer is live through a move, can append after prune, and releases on close", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const child = await writer();
    try {
      expect((await child.call({ cmd: "open", dir: path })).ok).toBe(true);
      backdate(path);
      expect((await findStores(agent))[0]?.live).toBe(true);
      expect((await pruneStores(agent, { ...deletion, keep: path }))[0]?.kept).toBe("current");
      expect((await pruneStores(agent, deletion))[0]?.kept).toBe("live");
      const moved = `${path}.${stamp}`;
      fs.renameSync(path, moved);
      await seed(path);
      const results = await pruneStores(agent, { ...deletion, keep: path });
      expect(results.find((e) => e.path === path)?.kept).toBe("current");
      expect(results.find((e) => e.path === moved)?.kept).toBe("live");
      expect((await child.call({ cmd: "append", text: "after prune" })).i).toBe(1);
      expect(contents(moved)).toContain("after prune");
      expect(contents(path)).not.toContain("after prune");
      expect((await child.call({ cmd: "close" })).ok).toBe(true);
      backdate(moved);
      expect((await pruneStores(agent, { ...deletion, keep: path })).find((e) => e.path === moved)).toBeDefined();
      expect(fs.existsSync(moved)).toBe(false);
    } finally { await child.stop(); }
  }, 20_000);

  test("a writer pinned before lock cannot recover the deleted inode or damage a replacement", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const child = await writer();
    const go = join(agent, "resume");
    try {
      expect((await child.call({ cmd: "delayed-open", dir: path, go })).event).toBe("pinned");
      expect(await pruneStores(agent, deletion)).toHaveLength(1);
      expect(fs.existsSync(path)).toBe(false);
      const replacement = await Store.open(path);
      try {
        replacement.append("user", "new inode");
        const temp = join(path, `.view-${randomUUID()}.tmp`);
        fs.writeFileSync(temp, "not yours");
        fs.writeFileSync(go, "");
        expect((await child.reply()).ok).toBe(false);
        expect(fs.readFileSync(temp, "utf8")).toBe("not yours");
        expect(replacement.append("user", "still writable").i).toBe(1);
      } finally { await replacement.close(); }
    } finally { await child.stop(); }
  }, 20_000);

  test("the lease excludes another process at isolation and final rmdir; a new public store survives", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const move = native.moveExclusive;
    const unlink = native.removeChild;
    const observations: string[] = [];
    const moving = spyOn(native, "moveExclusive").mockImplementation((fd, from, to) => {
      observations.push(compete(path));
      move(fd, from, to);
      observations.push(compete(path));
    });
    const removing = spyOn(native, "removeChild").mockImplementation((fd, name, directory) => {
      if (name.startsWith(".optchat-prune-")) observations.push(compete(join(agent, name)));
      unlink(fd, name, directory);
    });
    try {
      expect(await pruneStores(agent, deletion)).toHaveLength(1);
    } finally { moving.mockRestore(); removing.mockRestore(); }
    expect(observations).toEqual(["StoreLeaseConflictError", "opened", "StoreLeaseConflictError"]);
    expect(contents(path)).toContain("replacement writer");
    expect(contents(path)).not.toContain("keep this history");
  }, 20_000);

  test("a replacement at a checked log name after preflight survives in quarantine", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const name = basename(log(path));
    const replacement = join(agent, "replacement");
    const data = "x".repeat(fs.statSync(log(path)).size);
    fs.writeFileSync(replacement, data, { mode: 0o600 });
    backdate(replacement);
    const inode = fs.statSync(replacement, { bigint: true }).ino;
    let moved = "";
    const move = native.moveExclusiveAt;
    const spy = spyOn(native, "moveExclusiveAt").mockImplementation((fd, from, target, to) => {
      if (from === name) {
        fs.renameSync(replacement, join(stores.fdPath(fd), from));
        moved = join(stores.fdPath(target), to);
      }
      move(fd, from, target, to);
    });
    try {
      await expect(pruneStores(agent, deletion)).rejects.toThrow(/Prune stopped during removal .* Check .*\.optchat-prune-/);
    } finally { spy.mockRestore(); }
    expect(moved).not.toBe("");
    expect(fs.statSync(dirname(moved)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(moved, { bigint: true }).ino).toBe(inode);
    expect(fs.readFileSync(moved, "utf8")).toBe(data);
    expect(fs.existsSync(path)).toBe(false);
  });

  test("rollback cannot replace even an empty directory at the public name", async () => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const move = native.moveExclusive;
    let isolated = "";
    const spy = spyOn(native, "moveExclusive").mockImplementation((fd, from, to) => {
      move(fd, from, to);
      if (from !== basename(path)) return;
      isolated = join(agent, to);
      fs.mkdirSync(path, { mode: 0o700 });
      fs.writeFileSync(join(isolated, "unexpected"), "must survive");
    });
    try {
      await expect(pruneStores(agent, deletion)).rejects.toThrow("could not restore");
    } finally { spy.mockRestore(); }
    expect(fs.readdirSync(path)).toEqual([]);
    expect(contents(isolated)).toContain("keep this history");
    expect(fs.readFileSync(join(isolated, "unexpected"), "utf8")).toBe("must survive");
    const reopened = await Store.open(isolated);
    await reopened.close();
  });

  test.each(["identity", "current", "age", "unexpected"])("rechecks %s after isolation, before any unlink", async (change) => {
    const agent = makeAgent();
    const path = await seed(join(agent, "optchat"));
    const replacement = await seed(join(agent, "replacement"));
    const keep = join(agent, "keep");
    fs.symlinkSync(replacement, keep);
    const moved = join(agent, "moved");
    const move = native.moveExclusive;
    let injected = false;
    const spy = spyOn(native, "moveExclusive").mockImplementation((fd, from, to) => {
      if (from !== basename(path)) return move(fd, from, to);
      injected = true;
      if (change === "identity") {
        fs.renameSync(path, moved);
        fs.renameSync(replacement, path);
        fs.unlinkSync(keep);
        fs.symlinkSync(path, keep);
      }
      move(fd, from, to);
      const isolated = join(dirname(path), to);
      if (change === "current") { fs.unlinkSync(keep); fs.symlinkSync(isolated, keep); }
      if (change === "age") fs.utimesSync(log(isolated), new Date(), new Date());
      if (change === "unexpected") fs.writeFileSync(join(isolated, "notes.txt"), "must survive");
    });
    try {
      expect(await pruneStores(agent, { ...deletion, keep })).toEqual([]);
    } finally { spy.mockRestore(); }
    expect(injected).toBe(true);
    expect(contents(path)).toContain("keep this history");
    if (change === "identity") expect(contents(moved)).toContain("keep this history");
    if (change === "unexpected") expect(fs.readFileSync(join(path, "notes.txt"), "utf8")).toBe("must survive");
    const reopened = await Store.open(change === "identity" ? moved : path);
    await reopened.close();
  });
});

describe("/optchat prune", () => {
  test("lists by default, rejects bad arguments and deletes only with --delete", async () => {
    const agent = makeAgent();
    const stale = await seed(join(storeRoots(agent)[1]!, key("stale")));
    const host = await openFakeHost(createOptChat(), { directory: agent, flags: { ...ALL_GATES_OFF, ...SMALL_NODES } });
    try {
      const listed = (await host.command("prune")).at(-1)?.message ?? "";
      expect(listed).toContain("1 items older than 30 days");
      expect(listed).toContain("Nothing was removed; add --delete.");
      expect(listed).toContain(stale);
      expect(fs.existsSync(stale)).toBe(true);
      for (const bad of ["prune --days 0", "prune --bogus", "prune --days", "prune --delete --delete",
        "prune --days 10 --days 5 --delete", "prune --days 9007199254740992 --delete"]) {
        const answer = await host.command(bad);
        expect(answer.at(-1)?.type).toBe("error");
        expect(answer.at(-1)?.message).toContain("usage: /optchat prune");
        expect(fs.existsSync(stale)).toBe(true);
      }
      const deleted = (await host.command("prune --days 30 --delete")).at(-1)?.message ?? "";
      expect(deleted).toContain("1 of 1 items older than 30 days removed");
      expect(fs.existsSync(stale)).toBe(false);
    } finally { await host.close(); }
  });
});
