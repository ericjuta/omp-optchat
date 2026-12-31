import { Buffer } from 'node:buffer';
import type { Context, History, Piece, RecordText } from './types.ts';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const line = ({ start, n, text }: Piece) => `${start}+${n}|${text.replace(/\r\n?|\n/g, ' ')}\n`;

export function render(pieces: Piece[]): string {
  return `<chat>\n${pieces.map(line).join('')}</chat>`;
}

// Each merge becomes due strictly before any merge that consumes it. Collect
// reachable parents bottom-up, then sort once in Memory.coarsen priority order.
function backbone(h: History, size: number, end: number, limit: number): Context | null {
  const target = limit - Math.min(16_384, Math.ceil(size / 5));
  const stack: Piece[] = [];
  const merges: { parent: Piece; due: number; delta: number }[] = [];
  for (let p of h.view) {
    while (stack.length) {
      const left = stack.at(-1)!;
      const n = 2 * p.n;
      if (left.n !== p.n || left.start % n !== 0) break;
      const text = h.nodes.get(`${left.start}:${n}`);
      if (text === undefined) break;
      const parent = { start: left.start, n, text };
      const due = (end - (parent.start + n - 1)) / p.n;
      const delta = bytes(line(parent)) - bytes(line(left)) - bytes(line(p));
      merges.push({ parent, due, delta });
      stack.pop();
      p = parent;
    }
    stack.push(p);
  }
  merges.sort((x, y) => y.due - x.due || x.parent.start - y.parent.start);

  // A stored parent can be larger than its children. If the reserve is
  // unreachable, keep the smallest prefix reached without dropping coverage.
  let best = size, count = 0;
  for (const [i, merge] of merges.entries()) {
    size += merge.delta;
    if (size < best) { best = size; count = i + 1; }
    if (size <= target) break;
  }
  if (best > limit) return null;
  const parts = new Map(h.view.map(p => [p.start, p]));
  for (const { parent } of merges.slice(0, count)) {
    parts.set(parent.start, parent);
    parts.delete(parent.start + parent.n / 2);
  }
  return { pieces: [...parts.values()], bytes: best, prefixBytes: best };
}

// Full originals use the chat envelope and the leaf's kind label, but retain
// even internal newlines. Don't build an oversized serialization to reject it.
function full(messages: RecordText[], limit: number): Context | null {
  const pieces: Piece[] = [];
  let size = bytes(render([]));
  for (const [start, { kind, text }] of messages.entries()) {
    size += bytes(`${start}+1|${kind}: `) + bytes(text) + 1;
    if (size > limit) return null;
    pieces.push({ start, n: 1, text });
  }
  return { pieces, bytes: size, prefixBytes: size };
}

// Bound individual passages, preferring a word break near the cut. Slice the
// original string (not its lowercase or flattened form), never across records.
function* chunks(text: string) {
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + 768, text.length);
    if (end < text.length) {
      const tail = text.slice(end - 128, end);
      const space = Math.max(tail.lastIndexOf(' '), tail.lastIndexOf('\n'));
      if (space >= 0) end -= tail.length - space - 1;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    yield { passage: text.slice(i, end), offset: i };
    i = end;
  }
}

const signals = [
  { weight: 4, re: /\b(decisions?|decided|agreed|chose|chosen|approved|rejected|must|never)\b/i },
  { weight: 3, re: /\b(unresolved|open question|todo|pending|blocked|remaining|follow[- ]?up)\b/i },
  { weight: 2, re: /\b(results?|outcomes?|passed|failed|failure|verified|errors?|exit code)\b/i },
];

function candidates(messages: RecordText[], query: string) {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu))];
  const frequency = new Map<string, number>();
  const pool = [];
  let seed = 0x6d2b79f5;
  for (const [start, { text, kind }] of messages.entries()) {
    const label = bytes(`\n[original ${start} ${kind}]\n`);
    for (const { passage, offset } of chunks(text)) {
      const lower = passage.toLowerCase();
      const hits = terms.filter(t => lower.includes(t));
      for (const t of hits) frequency.set(t, (frequency.get(t) ?? 0) + 1);
      let importance = 0, cue = -1;
      for (const { weight, re } of signals) {
        const at = passage.search(re);
        if (at < 0) continue;
        importance += weight;
        if (cue < 0) cue = at;
      }
      // Fixed-seed LCG: one draw per source chunk, never per query hit.
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pool.push({ start, offset, text: passage, label, hits, importance, cue, random: seed, relevance: 0, match: -1 });
    }
  }
  // Each distinct term votes once per chunk. Center a partial last passage
  // on its rarest hit, so a buried identifier need not be near the start.
  for (const c of pool) {
    let rarest = '';
    for (const t of c.hits) {
      const df = frequency.get(t)!;
      c.relevance += Math.log((pool.length + 1) / df);
      if (!rarest || df < frequency.get(rarest)!) rarest = t;
    }
    if (rarest) c.match = matchOffset(c.text, rarest);
  }
  return pool.reverse(); // newest first, also the stable tie-break
}

// Lowercasing can expand a character (e.g. İ). Keep offsets in the original.
function matchOffset(text: string, term: string) {
  const lower = text.toLowerCase();
  const at = lower.indexOf(term);
  if (text.length === lower.length) return at;
  let i = 0, j = 0;
  for (const ch of text) {
    j += ch.toLowerCase().length;
    if (j > at) return i;
    i += ch.length;
  }
  return -1;
}

function excerpt(text: string, room: number, focus: number) {
  const size = bytes(text);
  if (size <= room) return { text, start: 0 };
  const center = focus < 0 ? size : bytes(text.slice(0, focus));
  let skip = Math.min(size - room, center - Math.floor(room / 3));
  let start = 0, length = 0;
  for (const ch of text) {
    const width = bytes(ch);
    if (skip > 0) {
      skip -= width;
      start += ch.length;
    } else {
      if (width > room) break;
      room -= width;
      length += ch.length;
    }
  }
  return { text: text.slice(start, start + length), start };
}

export function allocate(h: History, query: string): Record<'A'|'B'|'C'|'D'|'E'|'R', Context | null> {
  // The persisted tiling, not the current log length, defines the cutoff.
  let end = 0;
  for (const { start, n } of h.view) {
    if (start !== end || !Number.isSafeInteger(n) || !Number.isInteger(Math.log2(n)) ||
        start % n !== 0 || start + n > h.messages.length) {
      throw new Error('invalid history view');
    }
    end += n;
  }
  const size = bytes(render(h.view));
  const A = { pieces: h.view.slice(), bytes: size, prefixBytes: size };
  const limit = Math.min(size, 128_000);
  const messages = h.messages.slice(0, end);
  const E = full(messages, limit);
  const base = backbone(h, size, end, limit);
  if (!base || base.bytes === limit) return { A, B: base, C: base, D: base, E, R: base };

  const pool = candidates(messages, query);
  const supplement = (order: typeof pool, focus?: 'cue' | 'match'): Context => {
    const pieces = base.pieces.slice();
    let size = base.bytes;
    for (const c of order) {
      if (size === limit) break;
      const room = limit - size - c.label;
      if (room <= 0) continue;
      const { text, start } = excerpt(c.text, room, focus ? c[focus] : -1);
      if (!text) continue;
      pieces.push({ start: c.start, n: 1, text, originalOffset: c.offset + start });
      size += c.label + bytes(text);
    }
    return { pieces, bytes: size, prefixBytes: base.bytes };
  };
  return {
    A, B: supplement(pool),
    C: supplement(pool.toSorted((x, y) => y.importance - x.importance), 'cue'),
    D: supplement(pool.toSorted((x, y) => y.relevance - x.relevance), 'match'),
    E, R: supplement(pool.toSorted((x, y) => y.random - x.random)),
  };
}
