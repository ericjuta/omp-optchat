import { dlopen, FFIType as t, ptr, type Library } from "bun:ffi";
import { closeSync, constants, openSync, readFileSync } from "node:fs";

// Node has no *at calls. In particular, macOS F_GETPATH gives a pathname that
// another opener can replace. Never resolve a mutation through that pathname.
const darwin = process.platform === "darwin";
const rename = darwin ? "renameatx_np" : "renameat2";
const O_CLOEXEC = darwin ? 0x01000000 : 0x80000;
const AT_REMOVEDIR = darwin ? 0x0080 : 0x200;
const NO_REPLACE = darwin ? 0x4 : 1; // RENAME_EXCL / RENAME_NOREPLACE

const bindings = {
  openat: { args: [t.i32, t.ptr, t.i32], returns: t.i32 },
  mkdirat: { args: [t.i32, t.ptr, darwin ? t.u16 : t.u32], returns: t.i32 },
  unlinkat: { args: [t.i32, t.ptr, t.i32], returns: t.i32 },
  [rename]: { args: [t.i32, t.ptr, t.i32, t.ptr, t.u32], returns: t.i32 },
} as const;

type PruneLibrary = Library<typeof bindings>;
let libc: PruneLibrary | undefined;

function load(): PruneLibrary {
  const library = darwin ? "libSystem.B.dylib" : "libc.so.6";
  try {
    return dlopen(library, bindings);
  } catch (cause) {
    throw new Error(`Cannot load native prune functions from ${library}: ${String(cause)}`, { cause });
  }
}

function component(name: string): Buffer {
  if (!name || name === "." || name === ".." || /[\0/]/.test(name)) throw new Error("Invalid prune entry");
  return Buffer.from(`${name}\0`);
}

// st_dev alone misses bind mounts within the same Linux filesystem. Linux already
// requires procfs for store descriptors. Unknown mount identity is never permission.
function mountId(fd: number): string {
  const id = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
  if (!id) throw new Error("Cannot identify prune mount");
  return id;
}

/** Run outside per-candidate checks, even if no store exists. */
export function checkPruneEnvironment(agent: string): void {
  if ((process.platform !== "linux" && process.platform !== "darwin") || !process.getuid) {
    throw new Error("Prune requires Linux or macOS with POSIX user IDs");
  }
  libc ??= load();
  if (darwin) return;
  let fd: number;
  try {
    fd = openSync(agent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (cause) {
    // A missing directory or alias is not a discovery root.
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((cause as NodeJS.ErrnoException).code ?? "")) return;
    throw new Error(`Cannot open agent directory ${agent} to check its mount`, { cause });
  }
  try {
    mountId(fd);
  } catch (cause) {
    throw new Error(`Cannot read mount identity for agent directory ${agent}`, { cause });
  } finally {
    closeSync(fd);
  }
}

export function openChild(parent: number, name: string, directory: boolean): number {
  const path = component(name);
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_CLOEXEC |
    (directory ? constants.O_DIRECTORY : 0);
  const fd = (libc ??= load()).symbols.openat(parent, ptr(path), flags);
  if (fd < 0) throw new Error(`Cannot open prune entry ${name}`);
  try {
    if (!darwin && mountId(parent) !== mountId(fd)) throw new Error("Prune cannot cross a mount");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function makePrivateDirectory(parent: number, name: string): void {
  const path = component(name);
  if ((libc ??= load()).symbols.mkdirat(parent, ptr(path), 0o700) !== 0) {
    throw new Error(`Cannot create prune directory ${name}`);
  }
}

/** Both ends of the move are relative to pinned directories. */
export function moveExclusiveAt(parent: number, from: string, target: number, to: string): void {
  const source = component(from);
  const destination = component(to);
  if ((libc ??= load()).symbols[rename](parent, ptr(source), target, ptr(destination), NO_REPLACE) !== 0) {
    throw new Error(`Cannot move ${from} to ${to} without overwriting`);
  }
}

/** Never overwrite even an empty directory during isolation or rollback. */
export function moveExclusive(parent: number, from: string, to: string): void {
  moveExclusiveAt(parent, from, parent, to);
}

/** One file or one empty directory. No descent and no path fallback on error. */
export function removeChild(parent: number, name: string, directory: boolean): void {
  const path = component(name);
  if ((libc ??= load()).symbols.unlinkat(parent, ptr(path), directory ? AT_REMOVEDIR : 0) !== 0) {
    throw new Error(`Cannot remove prune entry ${name}`);
  }
}
