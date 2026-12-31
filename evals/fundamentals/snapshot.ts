import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { History, Piece, RecordText } from './types.ts';

export const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('invalid or changed snapshot');
}

// Trusted local directories only. Pin exact daily file prefixes so later appends do not change a run.
type FilePin = { name: string; bytes: number; digest: string };
export type Snapshot = { dir: string; files: FilePin[]; length: number; parts: number[][] };
export function read(path: string, bytes?: number) {
  check(realpathSync(path) === resolve(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const size = bytes ?? stat.size;
    check(stat.isFile() && Number.isSafeInteger(size) && size > 0 && size <= Math.min(stat.size, 128 * 1024 ** 2));
    const data = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const n = readSync(fd, data, offset, size - offset, offset);
      check(n > 0);
      offset += n;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } finally { closeSync(fd); }
}

const day = /^\d{4}-\d\d-\d\d\.jsonl$/;
export function pin(dir: string): Snapshot {
  const { version, length, parts, compacting } = JSON.parse(read(join(dir, 'view.json')));
  check(version === 2 && compacting === false);
  const files = ['main', 'tree'].flatMap(stream => {
    const path = join(dir, stream);
    check(realpathSync(path) === resolve(path));
    return readdirSync(path).filter(name => day.test(name)).sort().map(name => {
      const data = read(join(path, name));
      check(data.endsWith('\n'));
      return { name: `${stream}/${name}`, bytes: Buffer.byteLength(data), digest: hash(data) };
    });
  });
  return { dir, length, parts, files };
}

export function load(snapshot: Snapshot): History {
  const { dir, length, parts, files } = snapshot;
  check(Number.isSafeInteger(length) && length > 0 && length <= 100_000 && Array.isArray(parts));
  const messages: RecordText[] = [];
  const nodes = new Map<string, string>();
  for (const file of files) {
    check(/^(main|tree)\/\d{4}-\d\d-\d\d\.jsonl$/.test(file.name));
    const data = read(join(dir, file.name), file.bytes);
    check(hash(data) === file.digest && data.endsWith('\n'));
    for (const line of data.slice(0, -1).split('\n')) {
      const { i, l, kind, size, text, metadata } = JSON.parse(line);
      check(Number.isSafeInteger(i) && i >= 0 && typeof text === 'string');
      if (file.name.startsWith('main/')) {
        check(i === messages.length && ['user', 'talk', 'tool', 'echo', 'note', 'work'].includes(kind));
        check(size === Buffer.byteLength(`${kind}: ${text}`));
        // Evidence excludes linked results of memory tools, even without a text marker.
        const resultFor = metadata?.resultFor;
        if (resultFor !== undefined) check(Number.isSafeInteger(resultFor) && resultFor >= 0 && resultFor < i);
        messages.push(resultFor === undefined ? { kind, text } : { kind, text, resultFor });
      } else {
        check(Number.isInteger(l) && l >= 0 && l <= 16 && size === Buffer.byteLength(text));
        const n = 2 ** l;
        const key = `${i * n}:${n}`;
        check((i + 1) * n <= length && !nodes.has(key));
        nodes.set(key, text);
      }
    }
  }
  check(messages.length === length);
  const view: Piece[] = [];
  let start = 0;
  for (const part of parts) {
    check(Array.isArray(part) && part.length === 2);
    const [l, i] = part;
    check(Number.isInteger(l) && l >= 0 && l <= 16 && Number.isInteger(i));
    const n = 2 ** l;
    const text = nodes.get(`${start}:${n}`);
    check(i * n === start && text !== undefined);
    view.push({ start, n, text });
    start += n;
  }
  check(start === length);
  return { messages, nodes, view };
}

// Drop later histories with a copied nontrivial run, even if their folder names differ.
export function distinct(h: History, seen: Set<string>) {
  const ids = h.messages.map(m => hash(`${m.kind}: ${m.text}`));
  const runs = new Set<string>();
  for (let i = 7; i < ids.length; i++) {
    const key = hash(ids.slice(i - 7, i + 1).join(''));
    if (seen.has(key)) return false;
    runs.add(key);
  }
  for (const key of runs) seen.add(key);
  return true;
}
