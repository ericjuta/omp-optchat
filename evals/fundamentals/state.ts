import { Buffer } from 'node:buffer';
import { allocate } from './policies.ts';
import type { Context, History, Piece, RecordText } from './types.ts';

// Only artifacts, not the words of recent dialogue, can join two work steps.
// Keep positions in the original string: case folding can change its length.
function* artifacts(text: string) {
  for (const m of text.matchAll(/[\p{L}\p{N}_@#./\\-]+/gu)) {
    if (m[0].length > 512) continue;
    const token = m[0].replaceAll('\\', '/').replace(/^\.\//, '').replace(/\.+$/, '');
    const file = /\p{L}/u.test(token) && (token.includes('/') || /\.\w{1,12}$/.test(token));
    if (file || /[a-z][A-Z]|\w_\w|^--\w|^#\d|^[A-Z]+-\d/.test(token)) {
      yield { key: token.toLowerCase(), at: m.index, file };
    }
  }
}

type Step = { start: number; end: number; turn: number; keys: Set<string> };

// History has no call IDs. Treat adjacent calls and their run of results as
// one working set, not as proof of which call produced which result.
function steps(messages: RecordText[]) {
  const list: Step[] = [];
  let turn = 0;
  for (let start = 0; start < messages.length;) {
    const { kind } = messages[start];
    if (kind === 'user') turn++;
    let end = start + 1;
    if (kind === 'tool') {
      while (messages[end]?.kind === 'tool') end++;
      while (messages[end]?.kind === 'echo' || messages[end]?.kind === 'work') end++;
    }
    const keys = new Set<string>();
    // A failing command may name the file only in its output. Bound the
    // whole step so a listing doesn't activate the entire repository.
    for (let i = start; i < end && keys.size < 16; i++) {
      const { text, kind } = messages[i];
      let hasArtifact = false;
      for (const { key, file } of artifacts(text)) {
        if (!file && kind !== 'tool' && kind !== 'work' && kind !== 'echo') continue;
        hasArtifact = true;
        keys.add(key);
        if (keys.size === 16) break;
      }
      // Repeated commands without paths are useful; the tool name alone isn't.
      if (kind === 'tool' && !hasArtifact && text.length <= 256 && /\s\S/.test(text)) keys.add(`call:${text}`);
    }
    list.push({ start, end, turn, keys });
    start = end;
  }
  return list;
}

function rank(messages: RecordText[], query: string) {
  const list = steps(messages);
  const active = new Map<string, number>();
  const named = new Set(Array.from(artifacts(query), a => a.key));
  // An explicit artifact can switch tasks. For a bare continuation, prefer
  // recent distinct touches; repeated reads don't evict the other open files.
  let touches = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const before = active.size;
    for (const key of list[i].keys) {
      if (active.has(key)) continue;
      if (named.has(key) || named.has(key.slice(key.lastIndexOf('/') + 1))) active.set(key, 4);
      else if (touches < 6) active.set(key, 1 / (1 + touches));
    }
    if (active.size > before) touches++;
    if (touches >= 6 && !named.size) break;
  }

  // One hop only: a test or companion file touched beside an active file
  // in a previous turn can retrieve its own earlier results. Never propagate
  // through an intervening user request or recursively flood the history.
  const related = new Map<string, number>();
  for (const [i, step] of list.entries()) {
    let direct = 0;
    for (const key of step.keys) direct = Math.max(direct, active.get(key) ?? 0);
    if (!direct) continue;
    for (let j = i - 1; j <= i + 1; j++) {
      const neighbor = list[j];
      if (neighbor?.turn !== step.turn || messages[neighbor.start].kind !== 'tool') continue;
      for (const key of neighbor.keys) related.set(key, Math.max(related.get(key) ?? 0, direct / 2));
    }
  }
  for (const [key, score] of related) active.set(key, Math.max(active.get(key) ?? 0, score));

  const pool = [];
  for (const step of list) {
    let weight = 0;
    for (const key of step.keys) weight = Math.max(weight, active.get(key) ?? 0);
    if (!weight) continue;
    for (let start = step.start; start < step.end; start++) {
      const { kind, text } = messages[start];
      if (!text) continue;
      // Prefer the evidence returned by a call over the call that located it.
      const result = kind === 'echo' || kind === 'work';
      const score = weight * (result ? 3 : kind === 'tool' ? 1 : 1.5);
      pool.push({ start, score });
    }
  }
  return { active, pool: pool.sort((a, b) => b.score - a.score || b.start - a.start) };
}

// One bounded passage per record. Cut only at UTF-8 character boundaries,
// but report the offset in JS string units for slicing the original record.
function passage(text: string, room: number, active: Map<string, number>) {
  if (text.length <= room && Buffer.byteLength(text) <= room) return { text, originalOffset: 0 };
  let focus = 0, best = 0;
  for (const { key, at } of artifacts(text)) {
    const weight = active.get(key) ?? 0;
    if (weight > best) { best = weight; focus = at; }
  }
  // At most `room` code units on either side can contribute to the clip.
  let base = Math.max(0, focus - room);
  if (base && /[\uDC00-\uDFFF]/.test(text[base])) base--;
  const window = text.slice(base, focus + room + 1);
  const center = Buffer.byteLength(text.slice(base, focus));
  let skip = Math.min(Buffer.byteLength(window) - room, center - Math.floor(room / 3));
  let originalOffset = base, length = 0;
  for (const ch of window) {
    const width = Buffer.byteLength(ch);
    if (skip > 0) {
      skip -= width;
      originalOffset += ch.length;
    } else {
      if (width > room) break;
      room -= width;
      length += ch.length;
    }
  }
  return { text: text.slice(originalOffset, originalOffset + length), originalOffset };
}

export function state(h: History, query: string): Context {
  const { A, B } = allocate(h, query);
  if (!A || !B) throw new Error('no fitting history backbone');
  const limit = Math.min(A.bytes, 128_000);
  if (B.prefixBytes === limit) return B;
  const last = h.view.at(-1);
  const end = last ? last.start + last.n : 0;
  const pieces: Piece[] = [];
  let covered = 0;
  for (const p of B.pieces) {
    if (covered === end) break;
    pieces.push(p);
    covered += p.n;
  }
  let bytes = B.prefixBytes;
  const messages = end === h.messages.length ? h.messages : h.messages.slice(0, end);
  const { active, pool } = rank(messages, query);
  if (!pool.length) return B;
  for (const { start } of pool) {
    const { kind, text } = messages[start];
    const label = Buffer.byteLength(`\n[original ${start} ${kind}]\n`);
    const room = Math.min(1024, limit - bytes - label);
    if (room <= 0) continue;
    const clip = passage(text, room, active);
    if (!clip.text) continue;
    pieces.push({ start, n: 1, ...clip });
    bytes += label + Buffer.byteLength(clip.text);
    if (bytes === limit) break;
  }
  return { pieces, bytes, prefixBytes: B.prefixBytes };
}
