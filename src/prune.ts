import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync, statSync, type BigIntStats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { METRICS_FILE } from "./metrics.js";
import { checkPruneEnvironment, makePrivateDirectory, moveExclusive, moveExclusiveAt, openChild, removeChild } from "./prune-fs.js";
import {
  isImageFile, isStreamFile, isViewFile, probeStoreLease, startsWithMessage, StoreLeaseConflictError, withStoreLease,
} from "./store.js";
import { LEDGER_FILE } from "./system1/ledger.js";

/** The first path is itself a store. The others contain keyed stores. */
export function storeRoots(agentDirectory: string): string[] {
  return [join(agentDirectory, "optchat"), join(agentDirectory, "optchat-worktrees"), join(agentDirectory, "optchat-dirs")];
}

export interface StoreEntry {
  readonly path: string;
  readonly archived: boolean;
  readonly bytes: number;
  /** Latest of the archive stamp and all directory and file mtimes, in epoch milliseconds. */
  readonly newest: number;
  /** A connected writer socket or a typed lease conflict means live. */
  readonly live: boolean;
}

export interface PrunedStore {
  readonly path: string;
  readonly bytes: number;
  /** Why it was kept, or undefined after successful removal. */
  readonly kept?: "live" | "current" | "listed";
}

// config.ts keyedName and store.ts archiveName. Match the entire basename, not
// just a suffix. Round-trip UTC to reject normalized dates and times (e.g. 24:00).
const STORE_NAME = /^(optchat|[a-z0-9._-]{1,40}-[0-9a-f]{16})(?:\.(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(?:-([1-9]\d*))?)?$/;

function classify(name: string, keyed: boolean): { archivedAt?: number } | undefined {
  const match = STORE_NAME.exec(name);
  if (!match || (match[1] === "optchat") === keyed) return;
  const [, , year, month, day, hour, minute, second, attempt] = match;
  if (!year) return {};
  if (attempt && (!Number.isSafeInteger(Number(attempt)) || Number(attempt) < 2)) return;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const date = new Date(iso);
  if (Number.isFinite(date.getTime()) && date.toISOString() === iso) return { archivedAt: date.getTime() };
}

const metadata = (path: string) => lstatSync(path, { bigint: true });
const descriptor = (fd: number) => fstatSync(fd, { bigint: true });
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a: BigIntStats, b: BigIntStats) => same(a, b) && a.mode === b.mode && a.uid === b.uid &&
  a.mtimeNs === b.mtimeNs && a.size === b.size && a.nlink === b.nlink;

function requireSafe(ok: boolean): void {
  if (!ok) throw new Error("Unrecognized or changed prune candidate");
}

/** Read-only checks only. An error rejects the whole candidate, never just one file. */
function checked<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}

function ownedDirectory(info: BigIntStats): boolean {
  return info.isDirectory() && info.uid === BigInt(process.getuid!()) && (info.mode & 0o722n) === 0o700n;
}

interface Candidate {
  path: string;
  parent: BigIntStats;
  root: BigIntStats;
  archivedAt?: number;
}

// Do not accept an agent/root alias. Darwin's system /var and /tmp aliases are
// also used by os.tmpdir(). No other symlink component is a discovery root.
function checkParent(path: string, expected: BigIntStats): void {
  const absolute = resolve(path);
  const canonical = process.platform === "darwin" ? absolute.replace(/^\/(var|tmp)\//, "/private/$1/") : absolute;
  requireSafe(realpathSync(path) === canonical);
  const named = metadata(path);
  requireSafe(ownedDirectory(named) && same(named, expected));
}

function candidates(agent: string): Candidate[] {
  const result: Candidate[] = [];
  const [, ...containers] = storeRoots(agent);
  for (const directory of [agent, ...containers]) {
    const listing = checked(() => {
      const parent = metadata(directory);
      checkParent(directory, parent);
      return { parent, names: readdirSync(directory) };
    });
    if (!listing) continue;
    for (const name of listing.names) {
      const type = classify(name, directory !== agent);
      if (!type) continue;
      const path = join(directory, name);
      const root = checked(() => metadata(path));
      if (root && ownedDirectory(root) && root.dev === listing.parent.dev) {
        result.push({ path, parent: listing.parent, root, ...type });
      }
    }
  }
  return result;
}

const STREAMS = ["main", "tree", "images"];
interface Manifest {
  bytes: number;
  newest: number;
  /** Relative name to inode and metadata. An empty name denotes the root. */
  entries: Map<string, BigIntStats>;
}

/** Inspect a complete layout, not log contents. Never replay, repair, chmod or collect garbage. */
function inspect(path: string, { root, archivedAt }: Candidate, before: number, previous?: Manifest): Manifest {
  const entries = new Map<string, BigIntStats>();
  let bytes = 0;
  // Store.archive renames the directory without changing its contents or mtimes.
  let newest = archivedAt ?? -Infinity;
  function entry(name: string, directory: boolean): BigIntStats {
    const info = metadata(join(path, name));
    requireSafe(info.dev === root.dev && (directory ? ownedDirectory(info) :
      info.isFile() && info.uid === root.uid && info.nlink === 1n && (info.mode & 0o422n) === 0o400n));
    if (previous) {
      const expected = previous.entries.get(name);
      requireSafe(expected !== undefined && unchanged(info, expected));
    }
    entries.set(name, info);
    if (!directory) bytes += Number(info.size);
    newest = Math.max(newest, Number(info.mtimeNs) / 1e6);
    return info;
  }
  requireSafe(unchanged(entry("", true), root));
  const names = readdirSync(path);
  requireSafe(STREAMS.every((name) => names.includes(name)));
  for (const name of names) {
    if (!STREAMS.includes(name)) {
      requireSafe(name === METRICS_FILE || name === LEDGER_FILE || isViewFile(name));
      entry(name, false);
      continue;
    }
    const stream = entry(name, true);
    const directory = join(path, name);
    for (const file of readdirSync(directory)) {
      requireSafe(name === "images" ? isImageFile(file) : isStreamFile(file));
      entry(join(name, file), false);
    }
    requireSafe(unchanged(metadata(directory), stream));
  }
  requireSafe(unchanged(metadata(path), root) && (!previous || previous.entries.size === entries.size));
  requireSafe(Number.isSafeInteger(bytes) && Number.isFinite(newest) && newest < before);
  return { bytes, newest, entries };
}

interface Current { path: string; info: BigIntStats }

function currentStore(path: string): Current {
  // Follow aliases only for exclusion. If the exclusion cannot be resolved, do not prune anything.
  const info = statSync(path, { bigint: true });
  requireSafe(info.isDirectory());
  return { path, info };
}

function isCurrent(candidate: Candidate, current?: Current): boolean {
  if (!current) return false;
  const now = currentStore(current.path);
  requireSafe(same(now.info, current.info));
  return resolve(current.path) === resolve(candidate.path) || same(now.info, candidate.root);
}

// A directory layout alone can belong to another application. Require a positive
// format check through the pinned root. Empty, damaged and uncertain stores stay put.
function identify(rootFd: number, manifest: Manifest): void {
  const first = [...manifest.entries.keys()].filter(name => name.startsWith("main/")).sort()[0];
  requireSafe(first !== undefined);
  const main = openChild(rootFd, "main", true);
  try {
    requireSafe(unchanged(descriptor(main), manifest.entries.get("main")!));
    const fd = openChild(main, basename(first!), false);
    try {
      requireSafe(unchanged(descriptor(fd), manifest.entries.get(first!)!) && startsWithMessage(fd));
    } finally { closeSync(fd); }
  } finally { closeSync(main); }
}

function checkFile(parent: number, name: string, expected: BigIntStats): void {
  const fd = openChild(parent, name, false);
  try {
    requireSafe(unchanged(descriptor(fd), expected));
  } finally {
    closeSync(fd);
  }
}

/**
 * Isolate under the lease. A writer can recreate the public name immediately. Never
 * use it for cleanup. A rename can race a move, so check the detached inode and the
 * entire manifest again before the first unlink. Restore only without replacement.
 */
function removeStore(candidate: Candidate, parentFd: number, rootFd: number, manifest: Manifest,
  before: number, current?: Current): boolean {
  const parent = dirname(candidate.path);
  const original = basename(candidate.path);
  const isolated = `.optchat-prune-${randomUUID()}`;
  const path = join(parent, isolated);
  try {
    moveExclusive(parentFd, original, isolated);
  } catch {
    return false;
  }
  const streams = new Map<string, number>();
  let started = false;
  try {
    checkParent(parent, candidate.parent);
    inspect(path, candidate, before, manifest);
    for (const name of STREAMS) {
      const fd = openChild(rootFd, name, true);
      streams.set(name, fd);
      requireSafe(unchanged(descriptor(fd), manifest.entries.get(name)!));
    }
    // Fail before deleting *any* files on a bad open, not halfway through the store.
    const files: { fd: number; name: string; expected: BigIntStats }[] = [];
    for (const [relative, expected] of manifest.entries) {
      if (!expected.isFile()) continue;
      const fd = dirname(relative) === "." ? rootFd : streams.get(dirname(relative))!;
      const name = basename(relative);
      checkFile(fd, name, expected);
      files.push({ fd, name, expected });
    }
    requireSafe(!isCurrent(candidate, current));
    requireSafe(unchanged(descriptor(rootFd), candidate.root) && unchanged(metadata(path), candidate.root));
    for (const [name, fd] of streams) requireSafe(unchanged(descriptor(fd), manifest.entries.get(name)!));
    // A holder of an old stream descriptor can still replace a checked name.
    // Move first, then verify and unlink only inside a new private directory.
    const quarantine = `.quarantine-${randomUUID()}`;
    makePrivateDirectory(rootFd, quarantine);
    started = true;
    const privateFd = openChild(rootFd, quarantine, true);
    try {
      const info = descriptor(privateFd);
      requireSafe(ownedDirectory(info) && (info.mode & 0o777n) === 0o700n);
      for (const { fd, name, expected } of files) {
        const target = randomUUID();
        moveExclusiveAt(fd, name, privateFd, target);
        checkFile(privateFd, target, expected);
        removeChild(privateFd, target, false);
      }
      requireSafe(same(metadata(join(path, quarantine)), info));
      removeChild(rootFd, quarantine, true);
    } finally { closeSync(privateFd); }
    for (const [name, fd] of streams) {
      requireSafe(same(metadata(join(path, name)), descriptor(fd)));
      removeChild(rootFd, name, true);
    }
    requireSafe(same(metadata(path), descriptor(rootFd)));
    removeChild(parentFd, isolated, true);
    return true;
  } catch (error) {
    if (!started) {
      try {
        moveExclusive(parentFd, isolated, original);
        return false;
      } catch (restore) {
        throw new AggregateError([error, restore], `Prune could not restore ${candidate.path}. Check ${path}.`);
      }
    }
    throw new Error(`Prune stopped during removal of ${candidate.path}. Check ${path}.`, { cause: error });
  } finally {
    const errors: unknown[] = [];
    for (const fd of streams.values()) {
      try { closeSync(fd); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, `Prune failed to close streams at ${path}`);
  }
}

interface Result extends StoreEntry { current: boolean }

async function visit(candidate: Candidate, before: number, remove: boolean, current?: Current): Promise<Result | undefined> {
  const { path, parent, root, archivedAt } = candidate;
  const directory = dirname(path);
  const initial = checked(() => inspect(path, candidate, before));
  if (!initial) return;
  const parentFd = checked(() => openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW));
  if (parentFd === undefined) return;
  try {
    const openRoot = () => checked(() => {
      checkParent(directory, parent);
      requireSafe(same(descriptor(parentFd), parent));
      return openChild(parentFd, basename(path), true);
    });
    const validate = (fd: number, live: boolean) => checked(() => {
      requireSafe(unchanged(descriptor(fd), root));
      identify(fd, initial);
      checkParent(directory, parent);
      const { bytes, newest } = inspect(path, candidate, before, initial);
      return { path, archived: archivedAt !== undefined, bytes, newest, current: isCurrent(candidate, current), live };
    });
    const rootFd = openRoot();
    if (rootFd === undefined) return;
    if (!remove && process.platform === "linux") {
      try {
        const status = await probeStoreLease(rootFd);
        return status === "unknown" ? undefined : validate(rootFd, status === "held");
      } finally { closeSync(rootFd); }
    }

    let live = false;
    try {
      if (remove) {
        return await withStoreLease(rootFd, () => {
          const entry = validate(rootFd, false);
          if (!entry || entry.current) return entry;
          if (removeStore(candidate, parentFd, rootFd, initial, before, current)) return entry;
        });
      }
      // macOS has no non-reserving probe. Release the flock immediately, with no work under it.
      await withStoreLease(rootFd, () => {});
    } catch (error) {
      if (!(error instanceof StoreLeaseConflictError)) {
        if (remove) throw error;
        return;
      }
      live = true;
    }
    // The lease helper closes its descriptor even on conflict. Reopen and verify the same inode.
    const readFd = openRoot();
    if (readFd === undefined) return;
    try { return validate(readFd, live); } finally { closeSync(readFd); }
  } finally {
    closeSync(parentFd);
  }
}

async function scan(directory: string, before: number, remove: boolean, keep: string): Promise<Result[]> {
  if (!directory || directory.split("/").includes("..")) return [];
  // A symlinked home is ordinary (/home/user -> /srv/...). Resolve the host's agent directory once.
  // Every component below the resolved path must then be real: checkParent refuses any other alias.
  const agent = checked(() => realpathSync(directory));
  if (!agent) return [];
  checkPruneEnvironment(agent);
  const current = keep ? checked(() => currentStore(keep)) : undefined;
  if (keep && !current) return [];
  const results: Result[] = [];
  for (const candidate of candidates(agent)) {
    const entry = await visit(candidate, before, remove, current);
    if (entry) results.push(entry);
  }
  return results.sort((a, b) => b.bytes - a.bytes);
}

/** List only complete, recognized stores. A listing is not authority to delete later. */
export async function findStores(agentDirectory: string, before = Infinity): Promise<StoreEntry[]> {
  return (await scan(agentDirectory, before, false, "")).map(({ current, ...entry }) => entry);
}

export function storeBytesLabel(bytes: number): string {
  if (bytes === 0) return "0 KB";
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export async function pruneStores(
  agentDirectory: string,
  options: { readonly days: number; readonly remove: boolean; readonly keep: string; readonly now?: number },
): Promise<PrunedStore[]> {
  const { days, keep, now = Date.now() } = options;
  const remove = options.remove === true;
  if (!Number.isSafeInteger(days) || days < 1 || !Number.isFinite(now) || typeof keep !== "string") return [];
  const entries = await scan(agentDirectory, now - days * 86_400_000, remove, keep);
  return entries.map(({ path, bytes, current, live }) => {
    const kept = current ? "current" : live ? "live" : !remove ? "listed" : undefined;
    return kept ? { path, bytes, kept } : { path, bytes };
  });
}
