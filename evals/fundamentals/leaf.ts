import { Buffer } from 'node:buffer';
import { terms as identifiers } from './probes.ts';
import { check } from './snapshot.ts';
import type { History } from './types.ts';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const label = 'echo: ';

// Take whole source lines in order, only paying for a line if it adds an
// identifier absent from the stored leaf and earlier selections.
function pack(source: string, summary: string, before: Set<string>) {
  const head = summary.startsWith(label) ? label : '';
  let room = bytes(summary) - bytes(head);
  const covered = new Set(before);
  const lines: string[] = [];
  for (const [line] of source.matchAll(/[^\r\n]+/g)) {
    const cost = bytes(line) + Number(lines.length > 0); // LF between lines
    if (cost > room) continue;
    const ids = identifiers(line);
    if (![...ids].some(id => !covered.has(id))) continue;
    lines.push(line);
    room -= cost;
    for (const id of ids) covered.add(id);
    if (!room) break;
  }
  if (!lines.length) return { text: summary, displaced: 0 };

  // Keep a summary prefix ending at a word boundary: a cut inside a token
  // could manufacture a shorter identifier. Charge the separator as well.
  let prefix = head;
  for (const [word] of summary.slice(head.length).matchAll(/\s*\S+/g)) {
    const cost = bytes(word);
    if (cost + 1 > room) break;
    prefix += word;
    room -= cost;
  }
  const text = prefix + (prefix === head ? '' : '\n') + lines.join('\n');
  return { text, displaced: bytes(summary) - bytes(prefix) };
}

/** Paired, per-message literal retention at the first compression, not the merged view. */
export function leafAudit(h: History): Record<string, number> {
  const totals = {
    longEchoes: 0, missingLeaves: 0, changed: 0,
    identifiers: 0, baseline: 0, variant: 0, lost: 0, gained: 0,
    baselineBytes: 0, variantBytes: 0, displacedBytes: 0,
  };
  for (const [i, message] of h.messages.entries()) {
    if (message.kind !== 'echo' || bytes(label) + bytes(message.text) <= 512) continue;
    totals.longEchoes++;
    const summary = h.nodes.get(`${i}:1`);
    if (summary === undefined) { totals.missingLeaves++; continue; }

    const before = identifiers(summary);
    const { text, displaced } = pack(message.text, summary, before);
    const after = identifiers(text);
    const cap = bytes(summary), size = bytes(text);
    check(size <= cap);
    totals.baselineBytes += cap;
    totals.variantBytes += size;
    totals.displacedBytes += displaced;
    if (text !== summary) totals.changed++;

    for (const id of identifiers(message.text)) {
      const was = before.has(id), now = after.has(id);
      totals.identifiers++;
      if (was) totals.baseline++;
      if (now) totals.variant++;
      if (was && !now) totals.lost++;
      if (!was && now) totals.gained++;
    }
  }
  return totals;
}
