import { readTextPage } from '../../src/archive.ts';
import { gatherEvidence, EVIDENCE_BYTES, EVIDENCE_PASSAGES } from '../../src/system1/evidence.ts';
import { development } from './replay.ts';
import { probes, hit } from './probes.ts';
import { check } from './snapshot.ts';
import type { History } from './types.ts';

// Force a cold lookup. This tests passage selection, not whether a model calls the tool.
export async function sourceScreen(histories: Iterable<History>, oracle = false) {
  const counts = { turns: 0, incomplete: 0, passages: 0, bytes: 0, correctRecord: 0, literal: 0, first: 0 };
  for (const h of histories) for (const p of probes(h)) {
    if (p.category !== 'continuation') continue;
    const result = await gatherEvidence({ sourceIdentity: {}, page(id, offset, bytes) {
      check(id >= 0 && id < p.end);
      const m = h.messages[id]!;
      return { ...readTextPage(m.text, offset, bytes), kind: m.kind };
    } }, oracle ? p.targets[0]!.literal : p.query, { upperBound: p.end });
    const target = p.targets[0]!;
    check(target.id < p.end && p.targets.length === 1);
    let bytes = 0;
    const pieces = result.passages.map(r => {
      check(r.id < p.end && r.id >= 0);
      const raw = Buffer.from(h.messages[r.id]!.text);
      check(raw.subarray(r.start, r.end).equals(Buffer.from(r.text)));
      bytes += Buffer.byteLength(r.text);
      return { start: r.id, n: 1, text: r.text, originalOffset: raw.subarray(0, r.start).toString().length };
    });
    check(bytes <= EVIDENCE_BYTES && pieces.length <= EVIDENCE_PASSAGES);
    counts.turns++;
    counts.incomplete += Number(!result.complete);
    counts.passages += pieces.length;
    counts.bytes += bytes;
    counts.correctRecord += Number(pieces.some(r => r.start === target.id));
    const original = h.messages[target.id]!.text;
    counts.literal += Number(hit(pieces, target, original));
    counts.first += Number(hit(pieces.slice(0, 1), target, original));
  }
  return counts;
}

if (import.meta.main) {
  try {
    check(process.argv.length === 4);
    const run = (oracle: boolean) => sourceScreen(development(process.argv[2]!, process.argv[3]!), oracle);
    console.log(JSON.stringify({ turn: await run(false), answerSupplied: await run(true) }));
  } catch {
    console.error('Source replay refused: check manifest, offsets and limits.');
    process.exitCode = 1;
  }
}
