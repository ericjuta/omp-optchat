import { leafAudit } from './leaf.ts';
import { state } from './state.ts';
import { development } from './replay.ts';
import { probes, prefix, hit } from './probes.ts';
import { allocate } from './policies.ts';
import { check } from './snapshot.ts';
import type { History } from './types.ts';

export function roundTwo(histories: Iterable<History>) {
  const leaves: Record<string, number> = Object.create(null);
  const turns = { eligible: 0, oversized: 0, control: 0, lexical: 0, state: 0,
    winsVsControl: 0, lossesVsControl: 0, winsVsLexical: 0, lossesVsLexical: 0 };
  let stores = 0;
  for (const history of histories) {
    stores++;
    for (const [key, count] of Object.entries(leafAudit(history))) {
      check(Number.isSafeInteger(count));
      leaves[key] = (leaves[key] ?? 0) + count;
    }
    for (const p of probes(history)) {
      if (p.category !== 'continuation') continue;
      const h = prefix(history, p.end);
      const { A, D } = allocate(h, p.query);
      check(A);
      if (A.bytes > 128_000) { turns.oversized++; continue; }
      const candidate = state(h, p.query);
      check(D && candidate.prefixBytes === D.prefixBytes && candidate.bytes <= A.bytes);
      let end = 0;
      for (const piece of candidate.pieces) {
        if (end < p.end) {
          check(piece.start === end && piece.text === h.nodes.get(`${end}:${piece.n}`));
          end += piece.n;
        } else {
          const offset = piece.originalOffset;
          check(offset !== undefined && offset >= 0 && piece.n === 1 && h.messages[piece.start]?.text.startsWith(piece.text, offset));
        }
      }
      check(end === p.end);
      const target = p.targets[0]!;
      const original = h.messages[target.id]!.text;
      const a = hit(A.pieces, target), d = hit(D.pieces, target, original), s = hit(candidate.pieces, target, original);
      turns.eligible++;
      turns.control += Number(a);
      turns.lexical += Number(d);
      turns.state += Number(s);
      turns.winsVsControl += Number(s && !a);
      turns.lossesVsControl += Number(!s && a);
      turns.winsVsLexical += Number(s && !d);
      turns.lossesVsLexical += Number(!s && d);
    }
  }
  check(stores > 0);
  return { stores, leaves, turns };
}

if (import.meta.main) {
  try {
    check(process.argv.length === 4);
    console.log(JSON.stringify(roundTwo(development(process.argv[2]!, process.argv[3]!))));
  } catch {
    console.error('Round two refused: check manifest, history, source offsets and byte budgets.');
    process.exitCode = 1;
  }
}
