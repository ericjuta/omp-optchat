import { connect } from "node:net";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, rmSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";

/**
 * Finding and reclaiming stale OptChat stores. A store is a directory holding a leased `main` log; its archive is a
 * sibling named `<dir>.<UTC stamp>`. Pruning never opens a store: it reads directory entries, and treats a store whose
 * writer lease socket answers as live. Nothing is removed without `--delete`, and never the store this session holds.
 */

/** The directories that can hold stores, given the OMP agent directory. */
export function storeRoots(agentDirectory: string): string[] {
  return [join(agentDirectory, "optchat"), join(agentDirectory, "optchat-worktrees"), join(agentDirectory, "optchat-dirs")];
}

/** One store or archive found under a root. */
export interface StoreEntry {
  readonly path: string;
  /** Whether this is an archive (`<dir>.<stamp>`) rather than a live-looking store directory. */
  readonly archived: boolean;
  /** UTF-8 bytes of every regular file in it, at most one level deep (stores keep their streams at the top). */
  readonly bytes: number;
  /** The newest mtime among the directory and its entries, in epoch milliseconds. */
  readonly newest: number;
  /** True when a writer's lease socket answers. */
  readonly live: boolean;
}

/** The lease socket name for a device/inode pair, as `Store` derives it. */
function leaseKey(dev: bigint, ino: bigint): string {
  return `\0omp-optchat-${createHash("sha256").update(`${dev}:${ino}`).digest("hex")}`;
}

/** Whether another process holds this store's lease: connecting to its abstract socket succeeds only while it listens. */
function leaseAnswers(dev: bigint, ino: bigint): Promise<boolean> {
  const key = leaseKey(dev, ino);
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = connect({ path: key });
  const settle = (live: boolean) => {
    socket.removeAllListeners();
    socket.destroy();
    resolve(live);
  };
  socket.once("connect", () => settle(true));
  socket.once("error", () => settle(false));
  setTimeout(() => settle(false), 250).unref();
  return promise;
}

/** Size and newest mtime of a store directory, without following links and without reading file contents. */
function inspect(path: string): { bytes: number; newest: number } {
  let bytes = 0;
  let newest = statSync(path).mtimeMs;
  for (const name of readdirSync(path)) {
    const entry = join(path, name);
    let info: Stats;
    try {
      info = lstatSync(entry);
    } catch {
      continue;
    }
    if (info.isFile()) bytes += info.size;
    else if (info.isDirectory() && name === "images") {
      for (const image of readdirSync(entry)) {
        try {
          const file = lstatSync(join(entry, image));
          if (file.isFile()) bytes += file.size;
        } catch {
          // A file removed between listing and stat is simply not counted.
        }
      }
    }
    newest = Math.max(newest, info.mtimeMs);
  }
  return { bytes, newest };
}

const ARCHIVE_STAMP = /\.\d{8}T\d{6}Z(-\d+)?$/;

/** Every store and archive under the given roots, optionally only ones whose newest write is older than `before`. */
export async function findStores(roots: readonly string[], before?: number): Promise<StoreEntry[]> {
  const found: StoreEntry[] = [];
  for (const root of roots) {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(root, name);
      let info: Stats;
      try {
        info = statSync(path);
      } catch {
        continue;
      }
      if (!info.isDirectory()) continue;
      let contents: string[];
      try {
        contents = readdirSync(path);
      } catch {
        continue;
      }
      // A store holds its log; anything else under these roots is not ours to size or remove.
      if (!contents.includes("main")) continue;
      const { bytes, newest } = inspect(path);
      if (before !== undefined && newest >= before) continue;
      // statSync reports number fields; bigint identity needs the bigint option, which the lease key hashes.
      const identity = statSync(path, { bigint: true });
      found.push({ path, archived: ARCHIVE_STAMP.test(name), bytes, newest, live: await leaseAnswers(identity.dev, identity.ino) });
    }
  }
  return found.sort((a, b) => b.bytes - a.bytes);
}

/** The fraction of a store's bytes that always stays: its `main` log and `tree` summaries are the chat. */
export function storeBytesLabel(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** One prune's report line and what it did. */
export interface PrunedStore {
  readonly path: string;
  readonly bytes: number;
  /** Why it was kept, or undefined when removed. */
  readonly kept?: "live" | "current" | "listed";
}

/**
 * Lists stale stores; with `remove`, deletes each one that is not live and not `current`. `keep` is the root of the
 * session's own store, never touched. A deleted store's directory tree goes with it: nothing in it is retained.
 */
export async function pruneStores(
  roots: readonly string[],
  options: { readonly days: number; readonly remove: boolean; readonly keep: string; readonly now?: number },
): Promise<PrunedStore[]> {
  const now = options.now ?? Date.now();
  const before = now - options.days * 24 * 60 * 60 * 1000;
  const candidates = await findStores(roots, before);
  const results: PrunedStore[] = [];
  for (const entry of candidates) {
    if (entry.path === options.keep) {
      results.push({ path: entry.path, bytes: entry.bytes, kept: "current" });
      continue;
    }
    if (entry.live) {
      results.push({ path: entry.path, bytes: entry.bytes, kept: "live" });
      continue;
    }
    if (!options.remove) {
      results.push({ path: entry.path, bytes: entry.bytes, kept: "listed" });
      continue;
    }
    rmSync(entry.path, { recursive: true, force: false });
    results.push({ path: entry.path, bytes: entry.bytes });
  }
  return results;
}
