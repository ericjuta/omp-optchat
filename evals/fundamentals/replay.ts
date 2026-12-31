import type { Corpus } from './freeze.ts';
import { allocate, render } from './policies.ts';
import { hit, prefix, probes, type Probe } from './probes.ts';
import { check, hash, load, read } from './snapshot.ts';
import type { Context, History, Piece } from './types.ts';

// Exploratory structured index, not a claim of speaker authority or task completion.
function timeline(h: History, reference: Context | null, cap: number): Context | null {
  if (!reference) return null;
  const pieces: Piece[] = [];
  let end = 0;
  for (const p of reference.pieces) {
    pieces.push(p);
    end += p.n;
    if (end === h.messages.length) break;
  }
  const prefixBytes = Buffer.byteLength(render(pieces));
  check(end === h.messages.length && prefixBytes === reference.prefixBytes);
  let bytes = prefixBytes;
  for (let start = end - 1; start >= 0 && bytes + 32 < cap; start--) {
    const { kind, text } = h.messages[start]!;
    if (kind !== 'user' && kind !== 'talk' && kind !== 'work') continue;
    for (const line of text.split(/[\r\n]+/)) {
      const tag = /\b(pending|unresolved|todo|blocked|remaining)\b/i.test(line) ? 'open'
        : /\b(approved|agreed|chose|instead|rejected|must|keep|never|decided)\b/i.test(line) ? 'decision'
        : /\b(passed|failed|result|verified)\b/i.test(line) ? 'result' : null;
      if (!tag || Buffer.byteLength(line) > 768) continue;
      const size = Buffer.byteLength(`\n[${tag} ${start} ${kind}] ${line}`);
      if (bytes + size > cap) continue;
      pieces.push({ start, n: 1, text: line });
      bytes += size;
    }
  }
  return { pieces, bytes, prefixBytes };
}

const arms = ['A', 'B', 'C', 'D', 'E', 'R', 'F'] as const;
function table() {
  return Object.fromEntries(arms.map(key => [key, {
    n: 0, found: 0, wins: 0, losses: 0, bytes: 0, prefix: 0, betterStores: 0, worseStores: 0, tiedStores: 0,
  }]));
}

export function compare(histories: Iterable<History>) {
  const results: Record<string, ReturnType<typeof table>> = {};
  const widths = Array.from({ length: 17 }, () => ({ available: 0, present: 0, lost: 0, gained: 0 }));
  const totals = { stores: 0, messages: 0, probes: 0, overBudget: 0, largeLeaves: 0, largeEchoes: 0,
    largeTargets: 0, largeTargetsPresent: 0, shortTargets: 0, shortTargetsPresent: 0,
    mergeSourcesOver512: 0, mergeSources: 0, missingContinuation: 0, canaryLeaks: 0 };
  for (const h of histories) {
    totals.stores++;
    totals.messages += h.messages.length;
    for (const m of h.messages) if (Buffer.byteLength(`${m.kind}: ${m.text}`) > 512) {
      totals.largeLeaves++;
      if (m.kind === 'echo') totals.largeEchoes++;
    }
    for (const key of h.nodes.keys()) {
      const [start, n] = key.split(':').map(Number);
      if (n < 2) continue;
      const left = h.nodes.get(`${start}:${n / 2}`), right = h.nodes.get(`${start + n / 2}:${n / 2}`);
      if (left === undefined || right === undefined) continue;
      totals.mergeSources++;
      if (Buffer.byteLength(`${left}\n${right}`) > 512) totals.mergeSourcesOver512++;
    }
    const local: Record<string, ReturnType<typeof table>> = {};
    const cases = probes(h);
    if (!cases.some(p => p.category === 'continuation')) totals.missingContinuation++;
    for (const p of cases) {
      const source = prefix(h, p.end);
      const cap = Buffer.byteLength(render(source.view));
      totals.probes++;
      if (cap > 128_000) { totals.overBudget++; continue; }
      validate(source, p);
      const contexts = allocate(source, p.query);
      const all = { ...contexts, F: timeline(source, contexts.B, cap) };
      const available = (c: Context) => p.targets.every(t => hit(c.pieces, t, source.messages[t.id]!.text));
      check(all.A && all.A.bytes === cap);
      const baseline = available(all.A);
      if (p.category !== 'continuation') for (const t of p.targets) {
        let previous: boolean | undefined;
        for (let l = 0, n = 1; n <= p.end; l++, n *= 2) {
          const start = t.id - t.id % n;
          const text = source.nodes.get(`${start}:${n}`);
          if (text === undefined) break;
          const level = widths[l]!;
          level.available++;
          const present = hit([{ start, n, text }], t);
          if (l === 0) {
            const m = source.messages[t.id]!;
            const large = Buffer.byteLength(`${m.kind}: ${m.text}`) > 512;
            totals[large ? 'largeTargets' : 'shortTargets']++;
            if (present) totals[large ? 'largeTargetsPresent' : 'shortTargetsPresent']++;
          }
          if (present) level.present++;
          if (previous && !present) level.lost++;
          if (previous === false && present) level.gained++;
          previous = present;
        }
      }
      for (const arm of arms) {
        const c = all[arm];
        if (!c) continue;
        check(c.bytes <= cap && c.prefixBytes <= c.bytes);
        if (p.category === 'absent') {
          if (c.pieces.some(piece => piece.text.includes('--optchat-absent-canary'))) totals.canaryLeaks++;
          continue;
        }
        const found = available(c);
        if (arm === 'E') check(found);
        for (const group of p.category === 'continuation' ? [p.category] : ['cued', p.category]) {
          const cell = (local[group] ??= table())[arm]!;
          cell.n++;
          cell.found += Number(found);
          cell.wins += Number(found && !baseline);
          cell.losses += Number(!found && baseline);
          cell.bytes += c.bytes;
          cell.prefix += c.prefixBytes;
        }
      }
    }
    for (const [category, counts] of Object.entries(local)) {
      const sum = results[category] ??= table();
      for (const arm of arms) {
        const row = counts[arm]!;
        if (!row.n) continue;
        row[row.wins > row.losses ? 'betterStores' : row.wins < row.losses ? 'worseStores' : 'tiedStores']++;
        for (const k of Object.keys(row) as Array<keyof typeof row>) sum[arm]![k] += row[k];
      }
    }
  }
  check(totals.stores > 0 && totals.canaryLeaks === 0);
  return { totals, widths, results };
}

function validate(h: History, p: Probe) {
  check(p.targets.length > 0 || p.category === 'absent');
  for (const t of p.targets) {
    check(!p.query.includes(t.literal) && t.id < p.end);
    check(hit([{ start: t.id, n: 1, text: h.messages[t.id]!.text }], t));
  }
}

export function* development(manifest: string, digest: string) {
  const data = read(manifest);
  check(hash(data) === digest);
  const corpus: Corpus = JSON.parse(data);
  for (const entry of corpus) {
    if (entry.split !== 'development') continue;
    const h = load(entry.snapshot);
    check(hash(JSON.stringify(probes(h))) === entry.probesDigest);
    yield h;
  }
}

if (import.meta.main) {
  try {
    check(process.argv.length === 4);
    const [, , path, digest] = process.argv;
    console.log(JSON.stringify({ digest, ...compare(development(path!, digest!)) }));
  } catch {
    console.error('Replay refused: verify the frozen manifest, source files, probe hash and comparison invariants.');
    process.exitCode = 1;
  }
}
