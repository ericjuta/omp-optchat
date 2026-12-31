import { allocate } from './policies.ts';
import { hit, prefix, probes } from './probes.ts';
import { development } from './replay.ts';
import { check } from './snapshot.ts';
import type { History, RecordText } from './types.ts';

/** Query construction only. This text is neither sent nor added to the scored context. */
export function expand(query: string, prior: RecordText[]) {
  const recent = prior.slice(-8).filter(m => m.kind === 'user' || m.kind === 'talk').slice(-2);
  const tokens = recent.flatMap(m => m.text.match(/[\p{L}\p{N}]{4,}/gu) ?? []);
  return [query, ...tokens.slice(-40)].join(' ');
}

export function followup(histories: Iterable<History>) {
  const out = { eligible: 0, overBudget: 0, changed: 0, control: 0, query: 0, expanded: 0,
    previousTool: 0, previousEcho: 0, noSharedTerm: 0,
    wonVsQuery: 0, lostVsQuery: 0, wonVsControl: 0, lostVsControl: 0 };
  for (const h of histories) {
    for (const p of probes(h)) {
      if (p.category !== 'continuation') continue;
      const source = prefix(h, p.end);
      const next = expand(p.query, source.messages);
      const { A, D } = allocate(source, p.query);
      check(A);
      if (A.bytes > 128_000) { out.overBudget++; continue; }
      const candidate = allocate(source, next).D;
      check(candidate && D && candidate.bytes <= A.bytes && candidate.prefixBytes === D.prefixBytes);
      const t = p.targets[0]!;
      check(t.id <= p.end - 32 && !next.includes(t.literal));
      // Descriptive only, evaluated after both allocations. This is not the ranker's tokenizer.
      const previous = source.messages[t.id]!;
      if (previous.kind === 'tool') out.previousTool++;
      if (previous.kind === 'echo') out.previousEcho++;
      const words = new Set(previous.text.toLowerCase().match(/[a-z0-9]{4,}/g));
      if (!p.query.toLowerCase().match(/[a-z0-9]{4,}/g)?.some(w => words.has(w))) out.noSharedTerm++;
      out.eligible++;
      if (next !== p.query) out.changed++;
      const control = hit(A.pieces, t), original = hit(D.pieces, t, previous.text), expanded = hit(candidate.pieces, t, previous.text);
      out.control += Number(control);
      out.query += Number(original);
      out.expanded += Number(expanded);
      out.wonVsQuery += Number(expanded && !original);
      out.lostVsQuery += Number(!expanded && original);
      out.wonVsControl += Number(expanded && !control);
      out.lostVsControl += Number(!expanded && control);
    }
  }
  return out;
}

if (import.meta.main) {
  try {
    check(process.argv.length === 4);
    console.log(JSON.stringify(followup(development(process.argv[2]!, process.argv[3]!))));
  } catch {
    console.error('Check the frozen inputs and query invariants.');
    process.exitCode = 1;
  }
}
