import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { open as openAsync, rename as renameAsync, unlink as unlinkAsync, type FileHandle } from "node:fs/promises";
import { createServer, Socket, type Server } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import {
  DEFAULT_PAGE_BYTES, inspectImage, parseImageDescriptor, parseMetadata, readTextPage, validateImage,
  type ImageAttachment, type ImageDescriptor, type ImageMimeType, type MessageMetadata, type TextPage,
} from "./archive.js";

export type Kind = "user" | "talk" | "tool" | "echo" | "note" | "work";
export interface Message {
  i: number;
  kind: Kind;
  text: string;
  size: number;
  date: string;
  readonly metadata?: MessageMetadata;
}
export interface MessagePage extends TextPage {
  readonly i: number;
  readonly kind: Kind;
  readonly date: string;
  readonly size: number;
  readonly metadata?: MessageMetadata;
}
export interface TreeNode {
  l: number;
  i: number;
  text: string;
  size: number;
}
export const nodeKey = (l: number, i: number): string => `${l}:${i}`;
/**
 * Durable main-view tiling. Ordered [level, index] parts cover messages
 * [0, length) exactly, each spanning [i * 2 ** l, (i + 1) * 2 ** l). Level-0
 * parts may still be unbuilt; higher levels name saved tree nodes. `length` may
 * trail the message log after a crash: the owner appends the durable suffix.
 * `compacting` latches a partially coarsened batch across restarts. No text.
 * `compactor` (v2) tiles [0, compactor.length) with built nodes only and
 * `compactor.length <= length`; its latch is independent of the main tiling.
 */
export interface ViewState {
  readonly length: number;
  readonly parts: ReadonlyArray<readonly [number, number]>;
  readonly compacting: boolean;
}
export interface ViewSnapshot extends ViewState {
  readonly version: 2;
  readonly compactor: ViewState;
}
/** Disk-only v1 snapshot, admitted once for migration and never written again. */
export interface LegacyViewSnapshot extends ViewState {
  readonly version: 1;
}

type Report = (message: string) => void;
type Stream = {
  /** User-facing location for diagnostics only; I/O goes through `fd`. */
  path: string;
  fd: number;
  writer?: { day: string; fd: number };
  /** Daily append handle for the asynchronous record path. */
  asyncWriter?: { day: string; handle: FileHandle };
};
type Lease =
  | { kind: "socket"; server: Server; failure?: Error }
  | { kind: "flock"; active: boolean };
interface ViewWrite {
  text: string;
  snapshot: ViewSnapshot;
  waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }>;
}
export interface PendingAppend {
  readonly message: Message;
  readonly durable: Promise<Message>;
}
/**
 * What a Store tells its observer about asynchronous writes: fixed labels, counts and a failure label.
 * Never record text, summary text or a path.
 */
export type StoreEvent =
  | { readonly type: "write-failure"; readonly phase: "record"; readonly stream: "main" | "tree"; readonly error: string }
  | { readonly type: "write-failure"; readonly phase: "view"; readonly stream: null; readonly error: string }
  | {
    readonly type: "close";
    readonly close: "close" | "archive";
    /** Record writes admitted but not settled when the close began. */
    readonly pendingRecords: number;
    /** View writes queued or in flight when the close began; coalesced snapshots count once. */
    readonly pendingViews: number;
    /** Time the close waited for those writes and for closing the daily writers. */
    readonly waitedMs: number;
    /** Daily writers that failed to close. A failed write has its own event. */
    readonly errors: number;
  };
/**
 * Called synchronously while the store still holds its directory, even when it is closing or failed. `sidecarPath`
 * resolves like `Store.sidecarPath` but works in those states; it is valid only during the call, and throws once the
 * lease is lost. Anything the observer throws is ignored.
 */
export type StoreObserver = (event: StoreEvent, sidecarPath: (name: string) => string) => void;
/** Another live writer holds this directory's lease. Nothing was read or changed in the directory. */
export class StoreLeaseConflictError extends Error {
  override name = "StoreLeaseConflictError";
}
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const filePattern = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const nodeFields = ["l", "i", "text", "size"];
const viewName = "view.json";
const digestName = /^[0-9a-f]{64}$/;
// randomUUID() emits lowercase RFC 4122 version-4 strings; nothing else is ours.
const uuidV4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const imageTempName = new RegExp(`^\\.image-${uuidV4}\\.tmp$`);
const viewTempName = new RegExp(`^\\.view-${uuidV4}\\.tmp$`);

/** Exact names written by the store. Maintenance must not expand these into globs. */
export function isStreamFile(name: string): boolean {
  const day = name.slice(0, 10);
  const date = new Date(`${day}T00:00:00.000Z`);
  return filePattern.test(name) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

export function isImageFile(name: string): boolean {
  return digestName.test(name) || imageTempName.test(name);
}

export function isViewFile(name: string): boolean {
  return name === viewName || viewTempName.test(name);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Names a write failure without its path: the error code and system call, or the message up to its first path. */
function failureLabel(error: unknown): string {
  if (error instanceof AggregateError && error.cause !== undefined) return failureLabel(error.cause);
  if (!(error instanceof Error)) return "unknown error";
  if ("code" in error && typeof error.code === "string") {
    return "syscall" in error && typeof error.syscall === "string" ? `${error.code} ${error.syscall}` : error.code;
  }
  // Store messages name files by absolute path, always last.
  return error.message.split("/", 1)[0]!.replace(/(?: at|:)? *$/, "") || "unknown error";
}

function checkSidecarName(name: string): void {
  if (name.length === 0 || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new Error(`Store sidecar name must be a single plain file name: ${JSON.stringify(name)}`);
  }
}

function record(value: unknown, fields: string[], where: string, optional: string[] = []): Record<string, unknown> {
  if (
    typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key) && !optional.includes(key)) ||
    !fields.every((field) => Object.hasOwn(value, field))
  ) {
    throw new Error(`Invalid record schema at ${where}`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const copied: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string") throw new Error(`Invalid record fields at ${where}`);
    const descriptor = descriptors[key]!;
    if (!("value" in descriptor) || !descriptor.enumerable) throw new Error(`Invalid record data property at ${where}`);
    copied[key] = descriptor.value;
  }
  return copied;
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isKind(value: unknown): value is Kind {
  return value === "user" || value === "talk" || value === "tool" ||
    value === "echo" || value === "note" || value === "work";
}

// Work kind and work metadata must describe each other exactly; only results may carry links.
function checkCoupling(kind: Kind, metadata: MessageMetadata | undefined, where: string): void {
  if ((kind === "work") !== (metadata?.work !== undefined)) {
    throw new Error(`Work kind and work metadata must accompany each other at ${where}`);
  }
  if (metadata?.resultFor !== undefined && kind !== "echo" && kind !== "work") {
    throw new Error(`resultFor requires echo or work kind at ${where}`);
  }
  if (metadata?.toolOutcome !== undefined && kind !== "echo") {
    throw new Error(`toolOutcome requires echo kind at ${where}`);
  }
  if (metadata?.coordination !== undefined && kind !== "note") {
    throw new Error(`coordination requires note kind at ${where}`);
  }
}

// Contiguous permanent IDs make association lookup allocation-free; legacy unlinked rows remain valid.
function checkAssociation(message: Message, messages: readonly Message[]): void {
  const target = message.metadata?.resultFor;
  if (target !== undefined && (target >= message.i || messages[target]?.kind !== "tool")) {
    throw new Error(`resultFor must name an earlier tool record at message ${message.i}`);
  }
}

function parseMessage(value: unknown, where: string): Message {
  const row = record(value, ["i", "kind", "text", "size", "date"], where, ["metadata"]);
  if (
    !isIndex(row.i) || !isKind(row.kind) || typeof row.text !== "string" ||
    typeof row.size !== "number" || row.size !== row.kind.length + 2 + Buffer.byteLength(row.text, "utf8") ||
    typeof row.date !== "string" || !Number.isFinite(Date.parse(row.date)) ||
    new Date(row.date).toISOString() !== row.date
  ) {
    throw new Error(`Invalid message schema, size, date, or index at ${where}`);
  }
  const metadata = Object.hasOwn(row, "metadata") ? parseMetadata(row.metadata) : undefined;
  checkCoupling(row.kind, metadata, where);
  return Object.freeze({
    i: row.i, kind: row.kind, text: row.text,
    size: row.size, date: row.date,
    ...(metadata === undefined ? {} : { metadata }),
  });
}

/** Positive identification for prune. Never replay, repair, log or return any record text. */
export function startsWithMessage(fd: number): boolean {
  const limit = 8 * 1024 * 1024;
  const chunk = Buffer.allocUnsafe(65_536);
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < limit) {
    const count = readSync(fd, chunk, 0, Math.min(chunk.length, limit - offset), offset);
    if (!count) return false;
    const bytes = chunk.subarray(0, count);
    const newline = bytes.indexOf(10);
    if (newline >= 0) {
      const end = bytes.subarray(0, newline);
      const line = parts.length ? Buffer.concat([...parts, end]) : end;
      try {
        return parseMessage(JSON.parse(decoder.decode(line)), "first record").i === 0;
      } catch {
        return false;
      }
    }
    parts.push(Buffer.from(bytes));
    offset += count;
  }
  return false;
}

function parseNode(value: unknown, where: string): TreeNode {
  const row = record(value, nodeFields, where);
  if (
    !isIndex(row.l) || row.l > 52 || !isIndex(row.i) ||
    typeof row.text !== "string" || row.text.length === 0 ||
    typeof row.size !== "number" || row.size !== Buffer.byteLength(row.text, "utf8")
  ) {
    throw new Error(`Invalid tree node schema, size, or coordinates at ${where}`);
  }
  return Object.freeze({
    l: row.l, i: row.i, text: row.text, size: row.size,
  });
}

// Reads every caller-controlled value once, then publishes a deep frozen copy.
// `builtOnly` requires every part to name a saved node, including level 0.
function parseTiling(
  length: unknown,
  parts: unknown,
  compacting: unknown,
  where: string,
  limit: number,
  nodes: ReadonlyMap<string, TreeNode>,
  builtOnly: boolean,
): ViewState {
  if (
    !isIndex(length) || length > limit ||
    typeof compacting !== "boolean" || !Array.isArray(parts)
  ) {
    throw new Error(`Invalid view tiling schema or length at ${where}`);
  }
  const count = parts.length;
  const copied: (readonly [number, number])[] = [];
  let end = 0;
  for (let k = 0; k < count; k++) {
    const part: unknown = parts[k];
    if (!Array.isArray(part) || part.length !== 2) {
      throw new Error(`Invalid view part ${k} at ${where}`);
    }
    const l: unknown = part[0];
    const i: unknown = part[1];
    if (!isIndex(l) || l > 52 || !isIndex(i)) {
      throw new Error(`Invalid view part ${k} coordinates at ${where}`);
    }
    const next = (i + 1) * 2 ** l;
    if (!Number.isSafeInteger(next) || i * 2 ** l !== end || next > length) {
      throw new Error(`View part ${nodeKey(l, i)} leaves a gap, overlap, or overrun at ${where}`);
    }
    if ((builtOnly || l > 0) && !nodes.has(nodeKey(l, i))) {
      throw new Error(`View part ${nodeKey(l, i)} names an unbuilt summary at ${where}`);
    }
    copied.push(Object.freeze([l, i] as const));
    end = next;
  }
  if (end !== length) {
    throw new Error(`View parts do not cover messages [0, ${length}) at ${where}`);
  }
  return Object.freeze({ length, parts: Object.freeze(copied), compacting });
}

function parseViewV2(value: unknown, where: string, messages: number, nodes: ReadonlyMap<string, TreeNode>): ViewSnapshot {
  const row = record(value, ["version", "length", "parts", "compacting", "compactor"], where);
  if (row.version !== 2) throw new Error(`Only version 2 view snapshots can be written at ${where}`);
  const main = parseTiling(row.length, row.parts, row.compacting, where, messages, nodes, false);
  const compactorWhere = `${where} compactor`;
  const compactor = record(row.compactor, ["length", "parts", "compacting"], compactorWhere);
  const built = parseTiling(compactor.length, compactor.parts, compactor.compacting, compactorWhere, main.length, nodes, true);
  return Object.freeze({ version: 2, ...main, compactor: built });
}

// Disk replay admits v1 only so the owner can migrate it once; anything else is rejected.
function parseSnapshot(value: unknown, where: string, messages: number, nodes: ReadonlyMap<string, TreeNode>): ViewSnapshot | LegacyViewSnapshot {
  if (typeof value === "object" && value !== null && (value as Record<string, unknown>).version === 1) {
    const row = record(value, ["version", "length", "parts", "compacting"], where);
    const main = parseTiling(row.length, row.parts, row.compacting, where, messages, nodes, false);
    return Object.freeze({ version: 1, ...main });
  }
  return parseViewV2(value, where, messages, nodes);
}

// Names daily files by the local wall-clock day a record is written.
function localDay(date: Date): string {
  const year = date.getFullYear();
  if (!Number.isFinite(date.getTime()) || year < 0 || year > 9999) {
    throw new Error("Store write clock must have a valid local year between 0000 and 9999");
  }
  return `${String(year).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function checkOwner(fd: number, path: string, directory: boolean): void {
  const info = fstatSync(fd);
  if (
    (directory ? !info.isDirectory() : !info.isFile()) ||
    info.uid !== process.getuid!() || (!directory && info.nlink !== 1)
  ) {
    throw new Error(`Store requires an owned ${directory ? "directory" : "regular file with one hard link"}: ${path}`);
  }
  const mode = directory ? 0o700 : 0o600;
  if ((info.mode & 0o7777) !== mode) {
    fchmodSync(fd, mode);
    fsyncSync(fd);
  }
}

const F_GETPATH = 50;
const DARWIN_PATH_MAX = 1024;
const LOCK_EX = 2;
const LOCK_NB = 4;
const DARWIN_EWOULDBLOCK = 35;
const darwinPathBuffer = Buffer.allocUnsafe(DARWIN_PATH_MAX);
const darwinLibc = process.platform === "darwin"
  ? dlopen("libSystem.B.dylib", {
    __fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    __error: { args: [], returns: FFIType.ptr },
  })
  : undefined;

function darwinFdPath(fd: number): string {
  if (!darwinLibc || darwinLibc.symbols.__fcntl(fd, F_GETPATH, ptr(darwinPathBuffer)) === -1) {
    throw new Error(`Failed to resolve path for descriptor ${fd}`);
  }
  const end = darwinPathBuffer.indexOf(0);
  if (end <= 0) throw new Error(`Resolved empty path for descriptor ${fd}`);
  return darwinPathBuffer.toString("utf8", 0, end);
}

/** Canonical filesystem path of an open file or directory descriptor. */
export function fdPath(fd: number): string {
  return process.platform === "darwin" ? darwinFdPath(fd) : readlinkSync(`/proc/self/fd/${fd}`);
}

// Linux procfs exposes each descriptor as a magic link to its inode; macOS
// F_GETPATH resolves the held vnode's canonical path from its parent chain.
// Node has no *at() calls, so `at(fd, name)` stands in for openat/mkdirat(fd, name):
// renaming or replacing the root or stream pathnames cannot redirect it, while
// O_NOFOLLOW still guards the final entry.
function descriptorPath(fd: number): string {
  return process.platform === "darwin" ? darwinFdPath(fd) : `/proc/self/fd/${fd}`;
}

function at(directoryFd: number, name: string): string {
  return `${descriptorPath(directoryFd)}/${name}`;
}

// `path` may be descriptor-relative; `display` names it in diagnostics.
function openDirectory(path: string, display: string, follow = false): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | (follow ? 0 : constants.O_NOFOLLOW));
  try {
    checkOwner(fd, display, true);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// Creates `name` inside the held parent and fsyncs that same parent, so the entry
// is durable where it was actually made, whatever the parent's pathname is now.
function makeDirectory(parentFd: number, name: string): void {
  try {
    mkdirSync(at(parentFd, name), { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  fsyncSync(parentFd);
}

// Existing ancestors belong to the caller: their symlinks are followed and they
// are never chmod'ed. Missing ancestors are created privately, each anchored to
// the descriptor of its parent.
function openAncestor(path: string): number {
  try {
    return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch (error) {
    if (!hasCode(error, "ENOENT") || dirname(path) === path) throw error;
  }
  const parent = openAncestor(dirname(path));
  try {
    makeDirectory(parent, basename(path));
    return openSync(at(parent, basename(path)), constants.O_RDONLY | constants.O_DIRECTORY);
  } finally {
    closeSync(parent);
  }
}

// The only pathname resolution of a Store's life. A caller's symlinked root alias
// is followed here once; the lease then binds the opened inode, and every later
// operation is relative to the returned descriptor.
function openRoot(path: string): number {
  if (dirname(path) === path) return openDirectory(path, path, true);
  const parent = openAncestor(dirname(path));
  try {
    makeDirectory(parent, basename(path));
    return openDirectory(at(parent, basename(path)), path, true);
  } finally {
    closeSync(parent);
  }
}

function openStream(rootFd: number, directory: string, name: "main" | "tree" | "images"): Stream {
  const path = join(directory, name);
  makeDirectory(rootFd, name);
  return { path, fd: openDirectory(at(rootFd, name), path) };
}

// An existing images directory is attached before replay so references can be
// verified; a missing one is created only after replay and snapshot validation.
function openExistingStream(rootFd: number, directory: string, name: "images"): Stream | undefined {
  const path = join(directory, name);
  try {
    return { path, fd: openDirectory(at(rootFd, name), path) };
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

function openFile(path: string, display: string, flags: number): number {
  // NONBLOCK makes hostile FIFOs/devices fail validation rather than hang open().
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    checkOwner(fd, display, false);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

async function acquireLease(rootFd: number): Promise<Lease> {
  if (process.platform === "darwin") {
    // BSD flock on the open directory descriptor binds the vnode description directly:
    // no lock file is created, same-process reopens fail, and close/process death releases it.
    if (!darwinLibc || darwinLibc.symbols.flock(rootFd, LOCK_EX | LOCK_NB) === -1) {
      const errnoPtr = darwinLibc?.symbols.__error();
      const errno = errnoPtr ? read.i32(errnoPtr, 0) : 0;
      if (errno === DARWIN_EWOULDBLOCK) {
        throw new StoreLeaseConflictError("Store is already open by another writer");
      }
      throw new Error(`Failed to lock Store directory (errno ${errno})`);
    }
    return { kind: "flock", active: true };
  }
  const identity = fstatSync(rootFd, { bigint: true });
  const key = createHash("sha256").update(`${identity.dev}:${identity.ino}`).digest("hex");
  const server = createServer((socket) => socket.destroy());
  const lease: Lease = { kind: "socket", server };
  const ready = Promise.withResolvers<void>();
  let listening = false;
  server.on("error", (error: Error) => {
    lease.failure = error;
    if (!listening) {
      ready.reject(hasCode(error, "EADDRINUSE")
        ? new StoreLeaseConflictError("Store is already open by another writer", { cause: error })
        : error);
    }
  });
  server.once("listening", () => {
    listening = true;
    server.unref();
    ready.resolve();
  });
  // Linux abstract sockets have no filesystem entry to unlink or steal.
  // All writers must share a network namespace. The kernel owns crash cleanup.
  server.listen({ path: `\0omp-optchat-${key}`, exclusive: true, backlog: 1 });
  await ready.promise;
  return lease;
}

function closeLease(lease: Lease): Promise<void> {
  if (lease.kind === "flock") {
    lease.active = false;
    return Promise.resolve();
  }
  if (!lease.server.listening) return Promise.resolve();
  const closed = Promise.withResolvers<void>();
  lease.server.close((error?: Error) => error ? closed.reject(error) : closed.resolve());
  return closed.promise;
}

function closeDescriptor(fd: number, errors: unknown[]): void {
  try { closeSync(fd); } catch (error) { errors.push(error); }
}

function closeStreams(streams: Stream[], errors: unknown[]): void {
  for (const stream of streams) {
    if (stream.writer) closeDescriptor(stream.writer.fd, errors);
    closeDescriptor(stream.fd, errors);
  }
}

async function release(rootFd: number, streams: Stream[], lease?: Lease): Promise<void> {
  const errors: unknown[] = [];
  closeStreams(streams, errors);
  closeDescriptor(rootFd, errors);
  // Release ownership only after every synchronous writer descriptor is closed.
  if (lease) {
    try { await closeLease(lease); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Failed to close Store resources");
}

function leaseActive(lease: Lease): boolean {
  return lease.kind === "flock" ? lease.active : !lease.failure && lease.server.listening;
}

/** Linux listing only. Connect to acquireLease's listener without binding its name. The caller owns rootFd. */
export async function probeStoreLease(rootFd: number): Promise<"held" | "free" | "unknown"> {
  if (process.platform !== "linux") return "unknown";
  const socket = new Socket();
  const result = Promise.withResolvers<"held" | "unknown">();
  const timer = setTimeout(() => result.resolve("unknown"), 250);
  try {
    const { dev, ino } = fstatSync(rootFd, { bigint: true });
    const key = createHash("sha256").update(`${dev}:${ino}`).digest("hex");
    socket.once("connect", () => result.resolve("held"));
    socket.once("error", result.reject);
    socket.connect({ path: `\0omp-optchat-${key}` });
    return await result.promise;
  } catch (error) {
    // The listener destroys each connection at once, so the reset can arrive before "connect". Only a listener resets.
    if (hasCode(error, "ECONNRESET")) return "held";
    return hasCode(error, "ECONNREFUSED") ? "free" : "unknown";
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

/** Takes ownership of an already open root descriptor, even on conflict. No mkdir, chmod, replay or GC. */
export async function withStoreLease<T>(rootFd: number, work: () => T): Promise<T> {
  let lease: Lease | undefined;
  try {
    lease = await acquireLease(rootFd);
    if (!leaseActive(lease)) throw new Error("Store lease failed");
    return await work();
  } finally {
    await release(rootFd, [], lease);
  }
}

// An opener can pause with rootFd before acquiring the lock. In the meantime another holder
// can archive or prune that inode and a new writer can take its old name. Check the requested
// path too: even fdPath() may have run after the move. Never start recovery on that stale fd.
function checkOpeningRoot(rootFd: number, requested: string, canonical: string): void {
  const held = fstatSync(rootFd, { bigint: true });
  for (const path of new Set([requested, canonical])) {
    const named = statSync(path, { bigint: true });
    if (!held.nlink || held.dev !== named.dev || held.ino !== named.ino) {
      throw new Error(`Store directory changed while opening ${requested}`);
    }
  }
}

function writeDurably(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  if (writeSync(fd, bytes) !== bytes.length) {
    throw new Error("Short Store write; close and reopen to recover the torn line");
  }
  fsyncSync(fd);
}

// Loads the committed view after log replay. Both the file and the rename that
// committed it become durable before the snapshot is published.
function loadView(
  rootFd: number,
  directory: string,
  messages: number,
  nodes: ReadonlyMap<string, TreeNode>,
): ViewSnapshot | LegacyViewSnapshot | undefined {
  const path = join(directory, viewName);
  let fd: number;
  try {
    fd = openFile(at(rootFd, viewName), path, constants.O_RDONLY);
  } catch (error) {
    // Stores written before view snapshots exist have none; the owner migrates.
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  let bytes: Buffer;
  try {
    fsyncSync(fd);
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncSync(rootFd);
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch (error) {
    throw new Error(`Malformed JSON or UTF-8 view snapshot at ${path}`, { cause: error });
  }
  return parseSnapshot(value, path, messages, nodes);
}

// Commits the view only after its complete private file is durable. Every name
// resolves against the leased root inode, even if the public root path moves.
// A failed write unlinks its own temporary; a crash may leave an inert
// `.view-<uuid>.tmp` (0600, no text), which the next Store.open reclaims.
function replaceView(rootFd: number, directory: string, text: string): void {
  const target = at(rootFd, viewName);
  try {
    // Refuse to replace a planted link or non-file; tightens a loose mode.
    closeSync(openFile(target, join(directory, viewName), constants.O_RDONLY));
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  const name = `.view-${randomUUID()}.tmp`;
  const display = join(directory, name);
  const temporary = at(rootFd, name);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  let pending = true;
  try {
    try {
      checkOwner(fd, display, false);
      const bytes = Buffer.from(text, "utf8");
      if (writeSync(fd, bytes) !== bytes.length) throw new Error(`Short Store write at ${display}`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
    pending = false;
    fsyncSync(rootFd);
  } catch (error) {
    if (pending) {
      try {
        unlinkSync(temporary);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `View write and temporary cleanup failed at ${display}`, { cause: error });
      }
    }
    throw error;
  }
}

async function checkOwnerAsync(handle: FileHandle, path: string, directory: boolean): Promise<void> {
  const info = await handle.stat();
  if (
    (directory ? !info.isDirectory() : !info.isFile()) ||
    info.uid !== process.getuid!() || (!directory && info.nlink !== 1)
  ) {
    throw new Error(`Store requires an owned ${directory ? "directory" : "regular file with one hard link"}: ${path}`);
  }
  const mode = directory ? 0o700 : 0o600;
  if ((info.mode & 0o7777) !== mode) {
    await handle.chmod(mode);
    await handle.sync();
  }
}

async function openFileAsync(path: string, display: string, flags: number): Promise<FileHandle> {
  const handle = await openAsync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    await checkOwnerAsync(handle, display, false);
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function syncDirectoryAsync(fd: number): Promise<void> {
  const handle = await openAsync(descriptorPath(fd), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeDurablyAsync(handle: FileHandle, text: string): Promise<void> {
  const bytes = Buffer.from(text, "utf8");
  const { bytesWritten } = await handle.write(bytes, 0, bytes.length);
  if (bytesWritten !== bytes.length) {
    throw new Error("Short Store write; close and reopen to recover the torn line");
  }
  await handle.sync();
}

// Asynchronous twin of replaceView: the same checks and commit order, off the main thread.
async function replaceViewAsync(rootFd: number, directory: string, text: string): Promise<void> {
  const target = at(rootFd, viewName);
  let existing: FileHandle | undefined;
  try {
    existing = await openFileAsync(target, join(directory, viewName), constants.O_RDONLY);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  } finally {
    if (existing !== undefined) await existing.close();
  }
  const name = `.view-${randomUUID()}.tmp`;
  const display = join(directory, name);
  const temporary = at(rootFd, name);
  const handle = await openAsync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  let pending = true;
  try {
    try {
      await checkOwnerAsync(handle, display, false);
      const bytes = Buffer.from(text, "utf8");
      const { bytesWritten } = await handle.write(bytes, 0, bytes.length);
      if (bytesWritten !== bytes.length) throw new Error(`Short Store write at ${display}`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameAsync(temporary, target);
    pending = false;
    const root = await openAsync(descriptorPath(rootFd), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await root.sync();
    } finally {
      await root.close();
    }
  } catch (error) {
    if (pending) {
      try {
        await unlinkAsync(temporary);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `View write and temporary cleanup failed at ${display}`, { cause: error });
      }
    }
    throw error;
  }
}

// Never let a concurrently enlarged file turn a bounded attachment into an
// unbounded read. Read one extra byte to reject growth, and recheck the inode.
function readImageBytes(fd: number, expected: number, display: string): Buffer {
  if (fstatSync(fd).size !== expected) throw new Error(`Image size mismatch at ${display}`);
  const bytes = Buffer.allocUnsafe(expected + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (count === 0) break;
    offset += count;
  }
  checkOwner(fd, display, false);
  if (offset !== expected || fstatSync(fd).size !== expected) throw new Error(`Image size changed at ${display}`);
  return bytes.subarray(0, expected);
}

// Content-addressed images live beside the logs. Identical bytes share one name;
// an existing entry is reread and must match the digest it was named for.
function storeImageBytes(imagesFd: number, display: string, descriptor: ImageDescriptor, bytes: Buffer): void {
  const target = at(imagesFd, descriptor.sha256);
  const existing = (() => {
    try {
      return openFile(target, join(display, descriptor.sha256), constants.O_RDONLY);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    }
  })();
  if (existing !== undefined) {
    try {
      if (!readImageBytes(existing, descriptor.bytes, display).equals(bytes)) throw new Error(`Corrupt stored image ${descriptor.sha256}`);
      // A previous writer could have died after rename but before directory fsync.
      fsyncSync(existing);
      fsyncSync(imagesFd);
    } finally {
      closeSync(existing);
    }
    return;
  }
  const name = `.image-${randomUUID()}.tmp`;
  const temporary = at(imagesFd, name);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  let pending = true;
  try {
    try {
      checkOwner(fd, join(display, name), false);
      if (writeSync(fd, bytes) !== bytes.length) throw new Error(`Short image write for ${descriptor.sha256}`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
    pending = false;
    fsyncSync(imagesFd);
  } catch (error) {
    if (pending) {
      try {
        unlinkSync(temporary);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `Image write and temporary cleanup failed for ${descriptor.sha256}`, { cause: error });
      }
    }
    throw error;
  }
}

// Sibling archive names of a closed store, tried in order: `<dir>.<UTC stamp>`, then `-2`, `-3`, ...
function archiveName(directory: string, now: Date, attempt: number): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return attempt === 1 ? `${directory}.${stamp}` : `${directory}.${stamp}-${attempt}`;
}

function fsyncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The first archive name for `directory` that is free now. Advisory: `Store.archive` claims the name itself. */
export function nextArchivePath(directory: string, now: Date): string {
  for (let attempt = 1; ; attempt++) {
    const candidate = archiveName(directory, now, attempt);
    try {
      lstatSync(candidate);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return candidate;
      throw error;
    }
  }
}

/**
 * Moves `directory` to a sibling archive and returns its path. The name is claimed with mkdir first: rename(2) would
 * silently replace an empty directory, and a taken name must never be replaced. Only the directory entry moves, so
 * every file keeps its bytes. `Store.archive` is the only caller and holds the store's lease throughout.
 */
function moveToArchive(directory: string, now: Date, report?: Report): string {
  for (let attempt = 1; ; attempt++) {
    const archive = archiveName(directory, now, attempt);
    try {
      mkdirSync(archive, { mode: 0o700 });
    } catch (error) {
      if (hasCode(error, "EEXIST")) continue;
      throw error;
    }
    try {
      renameSync(directory, archive);
    } catch (error) {
      // The claim is still our own empty directory: remove it, so a failed archive leaves nothing behind.
      try {
        rmdirSync(archive);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `Store archive and claim cleanup failed at ${archive}`, { cause: error });
      }
      throw error;
    }
    try {
      fsyncDirectory(dirname(directory));
    } catch (error) {
      // The rename is done and no file moved out of reach: only its durability is unconfirmed, so this is a warning.
      reportSafely(report, `Store archived to ${archive}, but syncing its parent directory failed: ${String(error)}`);
    }
    return archive;
  }
}

function reportSafely(report: Report | undefined, message: string): void {
  try { (report ?? console.warn)(message); } catch { /* Diagnostics must not change replay semantics. */ }
}

// Opens without following links; only an owned regular file is eligible for GC.
function isRegularFile(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (hasCode(error, "ELOOP") || hasCode(error, "ENOENT")) return false;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    return info.isFile() && info.uid === process.getuid!();
  } finally {
    closeSync(fd);
  }
}

// Startup-only reclamation, called by Store.open after the complete history and
// view snapshot validated, under the writer lease, so no save can be in flight.
// Replayed message metadata is the sole reference set. Only exact-name regular
// files are unlinked; symlinks, directories, and unknown entries are left alone.
// Each directory with successful unlinks is fsynced once, even after partial
// failures. Never throws: the Store stays usable and the outcome is reported once.
function collectGarbage(rootFd: number, images: Stream, messages: readonly Message[], report?: Report): void {
  const referenced = new Set<string>();
  for (const message of messages) {
    for (const image of message.metadata?.images ?? []) referenced.add(image.sha256);
  }
  let collected = 0;
  let failed = 0;
  const sweep = (dirFd: number, eligible: (name: string) => boolean): void => {
    let removed = 0;
    try {
      for (const name of readdirSync(descriptorPath(dirFd))) {
        if (!eligible(name)) continue;
        const path = at(dirFd, name);
        try {
          if (!isRegularFile(path)) continue;
          unlinkSync(path);
          removed++;
        } catch {
          failed++;
        }
      }
    } catch {
      failed++;
    }
    collected += removed;
    if (removed === 0) return;
    try {
      fsyncSync(dirFd);
    } catch {
      failed++;
    }
  };
  sweep(rootFd, (name) => viewTempName.test(name));
  sweep(images.fd, (name) => imageTempName.test(name) || (digestName.test(name) && !referenced.has(name)));
  if (collected === 0 && failed === 0) return;
  const warning = failed === 0 ? "" : `; warning: ${failed} cleanup operation(s) failed`;
  reportSafely(report, `Store garbage collection: collected ${collected} file(s)${warning}`);
}

/**
 * Private append-only storage on a local Linux or macOS filesystem supporting fsync.
 * An abstract Unix socket (Linux) or root-descriptor flock (macOS) owns the lock
 * until close/process death; there is no PID, age timeout, stale pathname, or lock
 * takeover. Published records are frozen. The collections are Store-owned; callers
 * read them, never mutate them. After open, all I/O is relative to held directory
 * descriptors (Linux procfs links or macOS F_GETPATH), so renaming or replacing the
 * root or stream pathnames cannot redirect replay, repairs, or writer rollover away
 * from the leased inode. Daily files are named by local write day; each message
 * keeps its caller-supplied date. `view.json` holds the latest committed
 * ViewSnapshot, replaced atomically.
 */
export class Store {
  readonly messages: Message[] = [];
  readonly nodes = new Map<string, TreeNode>();
  private view?: ViewSnapshot | LegacyViewSnapshot;
  private closing?: Promise<void>;
  private closed = false;
  private failed = false;
  /** FIFO of asynchronous record writes; always settles, never rejects. */
  private recordChain: Promise<void> = Promise.resolve();
  /** Record writes on `recordChain` that have not settled. */
  private pendingRecords = 0;
  /** Once set, synchronous record and view writes refuse to run: the two paths never interleave. */
  private asyncWritesStarted = false;
  private viewPending?: ViewWrite;
  private viewActive?: ViewWrite;
  private viewRun?: Promise<void>;
  private observer?: StoreObserver;

  private constructor(
    /** Canonical root path when opened, for reporting; never re-resolved for I/O. */
    readonly directory: string,
    private readonly rootFd: number,
    private readonly main: Stream,
    private readonly tree: Stream,
    private images: Stream | undefined,
    private readonly lease: Lease,
  ) {}

  static async open(directory: string, report?: Report): Promise<Store> {
    const supportedPlatform =
      (process.platform === "linux" && existsSync("/proc/self/fd")) ||
      process.platform === "darwin";
    if (!supportedPlatform || typeof process.getuid !== "function") {
      throw new Error("Store requires Linux procfs descriptor links or macOS descriptor path resolution, kernel writer locks and private POSIX filesystem permissions");
    }
    if (typeof directory !== "string" || directory.length === 0) {
      throw new Error("Store directory must be a nonempty path");
    }
    const requested = resolve(directory);
    const rootFd = openRoot(requested);
    const streams: Stream[] = [];
    let lease: Lease | undefined;
    try {
      const canonical = fdPath(rootFd);
      lease = await acquireLease(rootFd);
      checkOpeningRoot(rootFd, requested, canonical);
      const main = openStream(rootFd, canonical, "main");
      streams.push(main);
      const tree = openStream(rootFd, canonical, "tree");
      streams.push(tree);
      const images = openExistingStream(rootFd, canonical, "images");
      if (images) streams.push(images);
      const store = new Store(canonical, rootFd, main, tree, images, lease);
      store.replay(report);
      store.view = loadView(rootFd, canonical, store.messages.length, store.nodes);
      if (store.images === undefined) {
        store.images = openStream(rootFd, canonical, "images");
        streams.push(store.images);
      }
      collectGarbage(rootFd, store.images, store.messages, report);
      return store;
    } catch (error) {
      try {
        await release(rootFd, streams, lease);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Store open and cleanup failed", { cause: error });
      }
      throw error;
    }
  }

  /** Reports asynchronous write failures and the drain of each close or archive. At most one observer. */
  setObserver(observer: StoreObserver | undefined): void {
    this.observer = observer;
  }

  private emit(event: StoreEvent): void {
    try {
      this.observer?.(event, (name) => {
        checkSidecarName(name);
        if (!leaseActive(this.lease)) throw new Error("Store lock failed; another writer may hold its directory");
        return at(this.rootFd, name);
      });
    } catch { /* Diagnostics must not change write or close semantics. */ }
  }

  private assertWritable(): void {
    if (this.closed) throw new Error("Store is closing or closed");
    if (this.failed || !leaseActive(this.lease)) {
      throw new Error("Store write or lock failed; close and reopen before writing again");
    }
  }

  private validateCoverage(node: TreeNode): void {
    const end = (node.i + 1) * 2 ** node.l;
    if (!Number.isSafeInteger(end) || end > this.messages.length) {
      throw new Error(`Tree node ${nodeKey(node.l, node.i)} extends beyond the message range`);
    }
    if (node.l > 0 && (
      !this.nodes.has(nodeKey(node.l - 1, node.i * 2)) ||
      !this.nodes.has(nodeKey(node.l - 1, node.i * 2 + 1))
    )) {
      throw new Error(`Tree node ${nodeKey(node.l, node.i)} is missing a child dependency`);
    }
  }

  private replay(report?: Report): void {
    // Torn files keep their read descriptor so repair extends the inode just read.
    const torn: { fd: number; path: string }[] = [];
    const readStream = (stream: Stream, receive: (value: unknown, where: string) => void) => {
      for (const name of readdirSync(descriptorPath(stream.fd)).sort()) {
        const path = join(stream.path, name);
        if (!isStreamFile(name)) {
          throw new Error(`Unexpected Store stream entry: ${path}`);
        }
        const fd = openFile(at(stream.fd, name), path, constants.O_RDONLY);
        let retained = false;
        try {
          // A writer killed between write and fsync leaves complete-looking but
          // volatile records. Make every admitted file durable before publishing it.
          fsyncSync(fd);
          const bytes = readFileSync(fd);
          let offset = 0;
          let line = 0;
          while (offset < bytes.length) {
            const newline = bytes.indexOf(10, offset);
            const end = newline === -1 ? bytes.length : newline;
            const where = `${path}:${++line}`;
            let value: unknown;
            try {
              value = JSON.parse(decoder.decode(bytes.subarray(offset, end)));
            } catch {
              reportSafely(report, `Skipping malformed JSON or UTF-8 line at ${where}`);
              offset = end + 1;
              continue;
            }
            receive(value, where);
            offset = end + 1;
          }
          if (bytes.length > 0 && bytes[bytes.length - 1] !== 10) {
            torn.push({ fd, path });
            retained = true;
          }
        } finally {
          if (!retained) closeSync(fd);
        }
      }
      // Entries created by an interrupted writer become durable with their data.
      fsyncSync(stream.fd);
    };
    try {
      readStream(this.main, (value, where) => this.messages.push(parseMessage(value, where)));
      // Backdated clocks/daily filenames cannot reorder permanent addresses.
      this.messages.sort((a, b) => a.i - b.i);
      for (let i = 0; i < this.messages.length; i++) {
        const actual = this.messages[i]!.i;
        if (actual !== i) {
          throw new Error(`Message ID gap or duplicate: expected ${i}, found ${actual}; refusing to reindex history`);
        }
      }
      for (let i = 0; i < this.messages.length; i++) {
        checkAssociation(this.messages[i]!, this.messages);
      }
      readStream(this.tree, (value, where) => {
        const node = parseNode(value, where);
        const key = nodeKey(node.l, node.i);
        const previous = this.nodes.get(key);
        if (previous && (previous.text !== node.text || previous.size !== node.size)) {
          throw new Error(`Conflicting tree node ${key} at ${where}`);
        }
        if (!previous) this.nodes.set(key, node);
      });
      for (const node of this.nodes.values()) this.validateCoverage(node);
      for (const message of this.messages) {
        for (const image of message.metadata?.images ?? []) this.loadImage(image, true);
      }
      // Validate the complete history before making even append-only repairs.
      for (const { fd, path } of torn) {
        // Reopen the validated inode through its own descriptor link; no name lookup.
        const writer = openSync(descriptorPath(fd), constants.O_WRONLY | constants.O_APPEND);
        try { writeDurably(writer, "\n"); } finally { closeSync(writer); }
        reportSafely(report, `Recovered missing final newline at ${path}`);
      }
    } finally {
      for (const { fd } of torn) closeSync(fd);
    }
  }

  private assertSyncWriteAllowed(): void {
    if (this.asyncWritesStarted) {
      throw new Error("Store uses asynchronous writes; use the asynchronous write methods");
    }
  }

  private assertWritableQueued(): void {
    if (this.failed || !leaseActive(this.lease)) {
      throw new Error("Store write or lock failed; close and reopen before writing again");
    }
  }

  private enqueueRecordWrite<T>(operation: () => Promise<T>): Promise<T> {
    this.pendingRecords++;
    const run = this.recordChain.then(operation);
    const settle = (): void => { this.pendingRecords--; };
    this.recordChain = run.then(settle, settle);
    return run;
  }

  private async appendRecordAsync(stream: Stream, value: Message | TreeNode): Promise<void> {
    const day = localDay(new Date());
    try {
      if (stream.asyncWriter?.day !== day) {
        if (stream.asyncWriter) {
          const old = stream.asyncWriter;
          stream.asyncWriter = undefined;
          await old.handle.close();
        }
        const name = `${day}.jsonl`;
        const handle = await openFileAsync(
          at(stream.fd, name),
          join(stream.path, name),
          constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
        );
        stream.asyncWriter = { day, handle };
        await syncDirectoryAsync(stream.fd);
      }
      await writeDurablyAsync(stream.asyncWriter.handle, `${JSON.stringify(value)}\n`);
    } catch (error) {
      // A failed write or fsync may have committed data. Never reuse that ID in-process.
      this.failed = true;
      this.emit({
        type: "write-failure", phase: "record", stream: stream === this.main ? "main" : "tree", error: failureLabel(error),
      });
      throw error;
    }
  }

  private requestViewWrite(view: ViewSnapshot, text: string): Promise<void> {
    const waiter = Promise.withResolvers<void>();
    const active = this.viewActive;
    if (active !== undefined && active.text === text) {
      active.waiters.push(waiter);
      return waiter.promise;
    }
    const pending = this.viewPending;
    if (pending !== undefined) {
      // Latest snapshot wins: an unstarted write is replaced, and its waiters wait for this one.
      if (pending.text !== text) {
        pending.text = text;
        pending.snapshot = view;
      }
      pending.waiters.push(waiter);
      return waiter.promise;
    }
    if (active === undefined && this.view !== undefined && JSON.stringify(this.view) === JSON.stringify(view)) {
      waiter.resolve();
      return waiter.promise;
    }
    this.viewPending = { text, snapshot: view, waiters: [waiter] };
    this.viewRun ??= this.runViewWrites();
    return waiter.promise;
  }

  private takeViewPending(): ViewWrite | undefined {
    const pending = this.viewPending;
    this.viewPending = undefined;
    return pending;
  }

  private async runViewWrites(): Promise<void> {
    try {
      for (;;) {
        const pending = this.takeViewPending();
        if (pending === undefined) return;
        this.viewActive = pending;
        // Records queued before this snapshot must be durable before it names them.
        await this.recordChain;
        let active = pending;
        const newer = this.takeViewPending();
        if (newer !== undefined) {
          newer.waiters.unshift(...pending.waiters);
          active = newer;
          this.viewActive = newer;
        }
        try {
          this.assertWritableQueued();
          await replaceViewAsync(this.rootFd, this.directory, active.text);
        } catch (error) {
          this.failed = true;
          this.viewActive = undefined;
          this.emit({ type: "write-failure", phase: "view", stream: null, error: failureLabel(error) });
          for (const waiter of active.waiters) waiter.reject(error);
          const queued = this.takeViewPending();
          if (queued !== undefined) for (const waiter of queued.waiters) waiter.reject(error);
          return;
        }
        this.view = active.snapshot;
        this.viewActive = undefined;
        for (const waiter of active.waiters) waiter.resolve();
      }
    } finally {
      this.viewActive = undefined;
      this.viewRun = undefined;
    }
  }

  private appendRecord(stream: Stream, value: Message | TreeNode): void {
    this.assertWritable();
    this.assertSyncWriteAllowed();
    const day = localDay(new Date());
    try {
      if (stream.writer?.day !== day) {
        if (stream.writer) {
          const old = stream.writer;
          stream.writer = undefined;
          closeSync(old.fd);
        }
        const name = `${day}.jsonl`;
        const fd = openFile(at(stream.fd, name), join(stream.path, name), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
        stream.writer = { day, fd };
        fsyncSync(stream.fd);
      }
      writeDurably(stream.writer.fd, `${JSON.stringify(value)}\n`);
    } catch (error) {
      // A failed fsync may have committed data. Never reuse that ID in-process.
      this.failed = true;
      throw error;
    }
  }

  append(kind: Kind, text: string, date = new Date(), metadata?: MessageMetadata): Message {
    this.assertWritable();
    // Snapshot the supplied record date without invoking overridable Date methods.
    // It may be historical; the daily file is still the local day of this write.
    const time = date instanceof Date ? Date.prototype.getTime.call(date) : Number.NaN;
    if (!isKind(kind) || typeof text !== "string" || !Number.isFinite(time)) {
      throw new Error("Invalid message kind, text, or date");
    }
    const stored = metadata === undefined ? undefined : parseMetadata(metadata);
    checkCoupling(kind, stored, "new message");
    // Every referenced image must already be durable and intact before the record exists.
    for (const attachment of stored?.images ?? []) this.loadImage(attachment, true);
    const message: Message = Object.freeze({
      i: this.messages.length,
      kind,
      text,
      size: kind.length + 2 + Buffer.byteLength(text, "utf8"),
      date: new Date(time).toISOString(),
      ...(stored === undefined ? {} : { metadata: stored }),
    });
    checkAssociation(message, this.messages);
    this.appendRecord(this.main, message);
    this.messages.push(message);
    return message;
  }

  /**
   * Asynchronous twin of `append`: validates and publishes the next message immediately (so the
   * caller can plan its view snapshot synchronously, in the same order as `append`), and queues
   * its write and fsync in FIFO order off the main thread. `durable` resolves once the record is
   * durable; a failed write or fsync fails the Store closed (later writes are rejected and the
   * published record never becomes durable).
   */
  beginAppend(kind: Kind, text: string, date = new Date(), metadata?: MessageMetadata): PendingAppend {
    this.assertWritable();
    this.asyncWritesStarted = true;
    const time = date instanceof Date ? Date.prototype.getTime.call(date) : Number.NaN;
    if (!isKind(kind) || typeof text !== "string" || !Number.isFinite(time)) {
      throw new Error("Invalid message kind, text, or date");
    }
    const stored = metadata === undefined ? undefined : parseMetadata(metadata);
    checkCoupling(kind, stored, "new message");
    for (const attachment of stored?.images ?? []) this.loadImage(attachment, true);
    const message: Message = Object.freeze({
      i: this.messages.length,
      kind,
      text,
      size: kind.length + 2 + Buffer.byteLength(text, "utf8"),
      date: new Date(time).toISOString(),
      ...(stored === undefined ? {} : { metadata: stored }),
    });
    checkAssociation(message, this.messages);
    this.messages.push(message);
    const durable = this.enqueueRecordWrite(async () => {
      this.assertWritableQueued();
      await this.appendRecordAsync(this.main, message);
      return message;
    });
    return { message, durable };
  }

  /** Waits for one `beginAppend`'s durable write. */
  async appendAsync(kind: Kind, text: string, date = new Date(), metadata?: MessageMetadata): Promise<Message> {
    return this.beginAppend(kind, text, date, metadata).durable;
  }

  saveNode(value: TreeNode): void {
    this.assertWritable();
    const node = parseNode(value, "new tree node");
    this.validateCoverage(node);
    const key = nodeKey(node.l, node.i);
    const previous = this.nodes.get(key);
    if (previous) {
      if (previous.text !== node.text || previous.size !== node.size) {
        throw new Error(`Conflicting tree node ${key}`);
      }
      return;
    }
    this.appendRecord(this.tree, node);
    this.nodes.set(key, node);
  }

  /**
   * Asynchronous twin of `saveNode`: the node is published to `nodes` at call time (so a view
   * snapshot planned after it can name it), and its durable write follows in FIFO order on the
   * same queue as `appendAsync`. Resolves once durable; a failed write fails the Store closed.
   */
  saveNodeAsync(value: TreeNode): Promise<void> {
    this.assertWritable();
    this.asyncWritesStarted = true;
    const node = parseNode(value, "new tree node");
    this.validateCoverage(node);
    const key = nodeKey(node.l, node.i);
    const previous = this.nodes.get(key);
    if (previous) {
      if (previous.text !== node.text || previous.size !== node.size) {
        throw new Error(`Conflicting tree node ${key}`);
      }
      return Promise.resolve();
    }
    this.nodes.set(key, node);
    return this.enqueueRecordWrite(async () => {
      this.assertWritableQueued();
      await this.appendRecordAsync(this.tree, node);
    });
  }

  /** Validates and durably stores one image by SHA-256 content address. */
  saveImage(data: string, mimeType: ImageMimeType): ImageDescriptor {
    this.assertWritable();
    const { descriptor, bytes } = validateImage(data, mimeType);
    try {
      this.images ??= openStream(this.rootFd, this.directory, "images");
      storeImageBytes(this.images.fd, this.images.path, descriptor, bytes);
    } catch (error) {
      // The final rename may have happened before a directory fsync failed.
      this.failed = true;
      throw error;
    }
    return descriptor;
  }

  /** Reads one stored image, reverifying bytes, digest, format, and dimensions. */
  readImage(descriptor: ImageDescriptor | ImageAttachment): { readonly descriptor: ImageDescriptor; readonly data: string } {
    const attachment = descriptor !== null && typeof descriptor === "object" && Object.hasOwn(descriptor, "order")
      ? parseMetadata({ images: [descriptor] }).images![0]!
      : undefined;
    const expected = parseImageDescriptor(attachment === undefined ? descriptor : {
      sha256: attachment.sha256, mimeType: attachment.mimeType, bytes: attachment.bytes,
      width: attachment.width, height: attachment.height,
    });
    return Object.freeze({ descriptor: expected, data: this.loadImage(expected).toString("base64") });
  }

  /** Verified images attached to one message, in their recorded order. */
  readMessageImages(id: number): readonly { readonly attachment: ImageAttachment; readonly data: string }[] {
    const message = this.messageAt(id);
    return Object.freeze((message.metadata?.images ?? []).map((attachment) => Object.freeze({
      attachment,
      data: this.loadImage(attachment).toString("base64"),
    })));
  }

  /** One bounded UTF-8 page of a message's original text, with its record envelope. */
  readMessagePage(id: number, offset = 0, maxBytes = DEFAULT_PAGE_BYTES): MessagePage {
    const message = this.messageAt(id);
    const page = readTextPage(message.text, offset, maxBytes);
    return Object.freeze({
      ...page,
      i: message.i,
      kind: message.kind,
      date: message.date,
      size: message.size,
      ...(message.metadata === undefined ? {} : { metadata: message.metadata }),
    });
  }

  private messageAt(id: number): Message {
    if (this.closed) throw new Error("Store is closing or closed");
    if (!isIndex(id) || id >= this.messages.length) throw new Error("Unknown message ID");
    return this.messages[id]!;
  }

  // Reopens and verifies the descriptor's content, format, dimensions, and digest.
  private loadImage(descriptor: ImageDescriptor, durable = false): Buffer {
    if (this.closed) throw new Error("Store is closing or closed");
    const images = this.images;
    if (images === undefined) throw new Error(`Image ${descriptor.sha256} is not stored`);
    const display = join(images.path, descriptor.sha256);
    const fd = openFile(at(images.fd, descriptor.sha256), display, constants.O_RDONLY);
    let bytes: Buffer;
    try {
      bytes = readImageBytes(fd, descriptor.bytes, display);
      if (durable) {
        fsyncSync(fd);
        fsyncSync(images.fd);
      }
    } finally {
      closeSync(fd);
    }
    const inspected = inspectImage(bytes);
    if (
      bytes.length !== descriptor.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== descriptor.sha256 ||
      inspected.mimeType !== descriptor.mimeType ||
      inspected.width !== descriptor.width || inspected.height !== descriptor.height
    ) {
      throw new Error(`Image integrity check failed at ${display}`);
    }
    return bytes;
  }

  /** The last committed view; v1 appears only before a one-time migration save. */
  get viewSnapshot(): ViewSnapshot | LegacyViewSnapshot | undefined {
    return this.view;
  }

  /**
   * Durably commits a validated copy, then publishes it. Invalid input throws
   * without side effects; an I/O failure leaves the previous snapshot published
   * and fails the Store, since the replacement may or may not be durable.
   */
  saveView(value: ViewSnapshot): void {
    this.assertWritable();
    this.assertSyncWriteAllowed();
    const view = parseViewV2(value, "new view snapshot", this.messages.length, this.nodes);
    try {
      replaceView(this.rootFd, this.directory, `${JSON.stringify(view)}\n`);
    } catch (error) {
      this.failed = true;
      throw error;
    }
    this.view = view;
  }

  /**
   * Asynchronous, coalesced twin of `saveView`. At most one replacement is in flight; a newer
   * snapshot committed while one is queued or in flight supersedes the older one (latest wins),
   * and every caller waiting on a superseded snapshot resolves once the newer one is durable.
   * The replacement waits for record writes queued before it, so a snapshot never names a
   * record that is not yet durable. A failed replacement fails the Store closed.
   */
  async saveViewAsync(value: ViewSnapshot): Promise<void> {
    this.assertWritable();
    this.asyncWritesStarted = true;
    const view = parseViewV2(value, "new view snapshot", this.messages.length, this.nodes);
    return this.requestViewWrite(view, `${JSON.stringify(view)}\n`);
  }

  /**
   * The path of `name` inside this store's directory, relative to the held root descriptor: it follows the leased
   * inode when the directory is renamed or replaced, as every other Store write does. Valid only synchronously and
   * while the store is open: a closed store, or one whose lease failed, throws, because its descriptor number may
   * already belong to something else. `name` must be a single plain file name.
   */
  sidecarPath(name: string): string {
    checkSidecarName(name);
    this.assertWritable();
    return at(this.rootFd, name);
  }

  /**
   * Closes the store and moves its directory to a sibling archive, returning the archive path. The lease and the root
   * descriptor are kept until after the rename, so no other session can open the directory in between. The move is
   * refused, with nothing renamed, when `directory` no longer names the leased inode (it was moved or replaced).
   * A concurrent user `mv` between that check and the rename stays possible: rename(2) takes a pathname. Always
   * releases the descriptors and the lease exactly once; a later `close()` is a no-op. A failure before or at the
   * rename rejects with nothing moved. Once the rename has succeeded the archive is done: a descriptor or lease
   * close error after it is reported as a warning naming the archive, and the archive path is still returned.
   */
  archive(now: Date, report?: Report): Promise<string> {
    if (this.closed) return Promise.reject(new Error("Store is closing or closed"));
    // No await between marking closed and stopping writes, as in close().
    this.closed = true;
    const archived = this.archiveHeld(now, report);
    this.closing = archived.then(() => undefined, () => undefined);
    return archived;
  }

  private async archiveHeld(now: Date, report?: Report): Promise<string> {
    const errors: unknown[] = [];
    // Writes admitted before the archive close still finish and flush; the lease stays held.
    await this.finishWrites("archive", errors);
    closeStreams(this.openStreams(), errors);
    let archive: string | undefined;
    let failure: unknown;
    try {
      const held = fstatSync(this.rootFd, { bigint: true });
      let named: { dev: bigint; ino: bigint } | undefined;
      try {
        named = statSync(this.directory, { bigint: true });
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
      if (named?.dev !== held.dev || named.ino !== held.ino) {
        throw new Error(`Refusing to archive ${this.directory}: that path no longer names the store this session holds`);
      }
      archive = moveToArchive(this.directory, now, report);
    } catch (error) {
      failure = error;
    }
    try {
      await release(this.rootFd, [], this.lease);
    } catch (error) {
      errors.push(error);
    }
    if (failure !== undefined) {
      if (errors.length === 0) throw failure;
      throw new AggregateError([failure, ...errors], `Store archive and cleanup failed at ${this.directory}`, { cause: failure });
    }
    if (errors.length) {
      // The directory is already moved and nothing can undo that: failing here would leave the caller believing it
      // still holds an unarchived chat. Surface the close errors without turning the archive into a failure.
      // release() aggregates its own close errors; list the underlying ones.
      const causes = errors.flatMap((error) => error instanceof AggregateError ? error.errors : [error]);
      reportSafely(report, `Store archived to ${archive!}, but closing its resources failed: ${causes.map(String).join("; ")}`);
    }
    return archive!;
  }

  private openStreams(): Stream[] {
    return [this.main, this.tree, ...(this.images === undefined ? [] : [this.images])];
  }

  /**
   * Lets already-admitted writes finish, then closes the asynchronous daily writers and reports the drain. The caller
   * releases the directory and the lease afterwards.
   */
  private async finishWrites(close: "close" | "archive", errors: unknown[]): Promise<void> {
    const pendingRecords = this.pendingRecords;
    const pendingViews = Number(this.viewActive !== undefined) + Number(this.viewPending !== undefined);
    const started = performance.now();
    await this.recordChain;
    if (this.viewRun !== undefined) await this.viewRun;
    for (const stream of this.openStreams()) {
      const writer = stream.asyncWriter;
      if (writer === undefined) continue;
      stream.asyncWriter = undefined;
      try {
        await writer.handle.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (!this.asyncWritesStarted) return;
    this.emit({
      type: "close", close, pendingRecords, pendingViews,
      waitedMs: Math.round(performance.now() - started), errors: errors.length,
    });
  }

  private async closeHeld(): Promise<void> {
    const errors: unknown[] = [];
    await this.finishWrites("close", errors);
    try {
      await release(this.rootFd, this.openStreams(), this.lease);
    } catch (error) {
      if (error instanceof AggregateError) errors.push(...error.errors);
      else errors.push(error);
    }
    if (errors.length > 0) throw new AggregateError(errors, "Failed to close Store resources");
  }

  close(): Promise<void> {
    // No await between marking closed and refusing new writes. Writes admitted
    // earlier finish and fsync before the descriptors and lease are released.
    this.closed = true;
    return this.closing ??= this.closeHeld();
  }
}
