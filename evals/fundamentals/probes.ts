import type { History, Piece } from './types.ts';
import { check, hash } from './snapshot.ts';

// These are retrieval probes, not labels for a model answer or the truth of a statement.
export type Target = { id: number; literal: string };
export type Probe = {
  category: 'output' | 'recent' | 'directive' | 'open' | 'revision' | 'distant' | 'absent' | 'continuation';
  query: string;
  targets: Target[];
  end: number;
};
const identifier = /(?<![\w.-])(?:--[a-z][a-z0-9-]{4,48}|v?\d{1,3}\.\d{1,3}\.\d{1,4}|[a-zA-Z][\w.-]{2,55}\.(?:tsx?|py|rs|go|md|js|toml|yaml|jsonl?))(?![\w-]|\.\w)/g;
export const terms = (s: string) => new Set(s.match(identifier) ?? []);
export function hit(pieces: Piece[], target: Target, original?: string) {
  return pieces.some(p => {
    if (p.start > target.id || target.id >= p.start + p.n || !terms(p.text).has(target.literal)) return false;
    if (p.originalOffset === undefined) return true;
    // A passage can begin inside `11.2.3` and look like `1.2.3`. Match on the uncut source too.
    const offset = p.originalOffset;
    check(original !== undefined && p.n === 1 && original.startsWith(p.text, offset));
    return Array.from(original.matchAll(identifier)).some(m => m[0] === target.literal &&
      m.index >= offset && m.index + m[0].length <= offset + p.text.length);
  });
}

function cue(text: string, literal: string) {
  const start = text.indexOf(literal);
  const around = `${text.slice(Math.max(0, start - 90), start)} ${text.slice(start + literal.length, start + literal.length + 90)}`;
  const words = [...new Set(around.match(/[a-zA-Z][a-zA-Z0-9_-]{3,23}/g))];
  return words.filter(x => !literal.toLowerCase().includes(x.toLowerCase())).slice(0, 8).join(' ');
}

/** Only main records select probes. No knowledge of which items the summaries retained. */
export function probes({ messages }: Pick<History, 'messages'>): Probe[] {
  const end = messages.length;
  const byId = messages.map(m => terms(m.text));
  const owners = new Map<string, number[]>();
  byId.forEach((ids, i) => {
    for (const id of ids) {
      if (!owners.has(id)) owners.set(id, []);
      owners.get(id)!.push(i);
    }
  });
  const output: Probe[] = [];
  const used = new Set<number>();
  const options: { target: Target; clue: string; order: string }[] = [];
  for (const [literal, ids] of owners) {
    if (ids.length !== 1) continue;
    const id = ids[0]!;
    const m = messages[id]!;
    if (!['user', 'talk', 'echo', 'work'].includes(m.kind)) continue;
    const clue = cue(m.text, literal);
    if (clue.split(' ').length < 3 || clue.includes(literal)) continue;
    options.push({ target: { id, literal }, clue, order: hash(`allocation-v1:${id}:${literal}`) });
  }
  options.sort((a, b) => a.order < b.order ? -1 : 1);
  function select(category: Probe['category'], max: number, eligible: (id: number) => boolean) {
    for (const { target, clue } of options) {
      if (used.has(target.id) || !eligible(target.id)) continue;
      used.add(target.id);
      output.push({ category, query: `Which exact identifier occurred near these terms? ${clue}`, targets: [target], end });
      if (--max === 0) break;
    }
  }
  select('revision', 1, i => messages[i]!.kind === 'user' && /\b(instead|rather|revert|replace|actually|not|change|undo)\b/i.test(messages[i]!.text));
  select('directive', 1, i => messages[i]!.kind === 'user' && /\b(keep|must|never|use|only|require|enable|disable|always)\b/i.test(messages[i]!.text));
  select('open', 1, i => ['talk', 'work'].includes(messages[i]!.kind) && /\b(pending|todo|unresolved|remaining|blocked|next step)\b/i.test(messages[i]!.text));
  select('output', 2, i => messages[i]!.kind === 'echo' && i < end / 2);
  select('recent', 1, i => i >= end * 0.9);
  const first = options.find(o => o.target.id < end / 3 && !used.has(o.target.id));
  const last = options.find(o => o.target.id >= 2 * end / 3 && !used.has(o.target.id));
  if (first && last) {
    const query = `Find both identifiers near ${first.clue} and ${last.clue}`;
    const targets = [first.target, last.target];
    if (targets.every(t => !query.includes(t.literal))) output.push({ category: 'distant', query, targets, end });
  }
  // Real next user request. A previous ID reused by the next assistant/tool is a proxy for useful context.
  // Keep only one prior occurrence. Neither the supplied query nor a later line enters the historical view.
  outer: for (let i = end - 2; i >= end / 2; i--) {
    const turn = messages[i]!;
    if (turn.kind !== 'user' || turn.text.length < 12 || turn.text.length > 1500) continue;
    for (let j = i + 1; j < Math.min(end, i + 9) && messages[j]!.kind !== 'user'; j++) {
      if (!['tool', 'talk'].includes(messages[j]!.kind)) continue;
      for (const literal of byId[j]!) {
        const ids = owners.get(literal)!;
        if (ids[0]! > i - 32 || ids[1] !== j || turn.text.includes(literal)) continue;
        output.push({ category: 'continuation', query: turn.text, targets: [{ id: ids[0]!, literal }], end: i });
        break outer;
      }
    }
  }
  const absent = '--optchat-absent-canary';
  if (!owners.has(absent)) output.push({ category: 'absent', query: `Was ${absent} present?`, targets: [], end });
  return output;
}

/** Replay a settled append at a time using stored parents. Actual background completion order is unknown. */
export function prefix(h: History, end: number): History {
  check(Number.isInteger(end) && end > 0 && end <= h.messages.length);
  if (end === h.messages.length) return h;
  const nodes = new Map<string, string>();
  const view: Piece[] = [];
  // Build from the prefix alone. Do not use the final view to select a past layout.
  for (let n = 1; n <= end; n *= 2) for (let start = 0; start + n <= end; start += n) {
    const key = `${start}:${n}`;
    const text = h.nodes.get(key);
    if (text !== undefined) nodes.set(key, text);
  }
  let bytes = 0, compacting = false;
  for (let start = 0; start < end; start++) {
    const text = nodes.get(`${start}:1`);
    check(text !== undefined);
    view.push({ start, n: 1, text });
    bytes += Buffer.byteLength(text);
    if (!compacting && bytes <= 128_000) continue;
    // Mirror src/memory.ts coarsen: measure node text, not serialized line labels.
    while (bytes > 64_000) {
      let best = -1, due = -1;
      for (let j = 0; j + 1 < view.length; j++) {
        const a = view[j]!, b = view[j + 1]!;
        if (a.n !== b.n || a.start % (2 * a.n) || !nodes.has(`${a.start}:${2 * a.n}`)) continue;
        const age = (start + 1 - (b.start + b.n - 1)) / b.n;
        if (age > due) { best = j; due = age; }
      }
      if (best === -1) break;
      const a = view[best]!, b = view[best + 1]!;
      const parent = nodes.get(`${a.start}:${2 * a.n}`)!;
      bytes += Buffer.byteLength(parent) - Buffer.byteLength(a.text) - Buffer.byteLength(b.text);
      view.splice(best, 2, { start: a.start, n: 2 * a.n, text: parent });
    }
    compacting = bytes > 64_000;
  }
  return { nodes, view, messages: h.messages.slice(0, end) };
}
