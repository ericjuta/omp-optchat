// Offline only. Observe the pages read by one cold call. Neither selection arm sees a target.
import { Memory, MEMORY_RESULT_MARKS, MEMORY_TOOL_NAMES } from '../../src/memory.ts';
import { EVIDENCE_CHUNK_BYTES, type EvidenceOmission } from '../../src/evidence-index.ts';
import { readSourcePage } from '../../src/source-page.ts';
import { EVIDENCE_BYTES, EVIDENCE_PASSAGES, EVIDENCE_QUESTION_CHARS, gatherEvidence, type EvidenceMemory } from '../../src/system1/evidence.ts';
import { hit, probes, terms } from './probes.ts';
import { development } from './replay.ts';
import { check } from './snapshot.ts';
import type { History, RecordText } from './types.ts';

type Window = { id: number; start: number; end: number; text: string; totalBytes: number };
type Match = Window & { score: number; exact: boolean };

function indexLimit(reason: EvidenceOmission) {
  return reason === 'index-byte-limit' || reason === 'chunk-limit' || reason === 'message-limit';
}

function oneIdentifier(question: string) {
  const ids = terms(question);
  return ids.size === 1 ? [...ids][0] : undefined;
}

function memoryCall(m: RecordText) {
  return m.kind === 'tool' && MEMORY_TOOL_NAMES.some(name => m.text.startsWith(`${name} {`));
}

// Apply the same recursion filter even when counting records beyond a cold read limit.
export function excluded(prefix: readonly RecordText[], id: number) {
  const m = prefix[id]!;
  return memoryCall(m) || (m.kind === 'echo' && (MEMORY_RESULT_MARKS.some(mark => m.text.startsWith(mark)) ||
    (m.resultFor !== undefined && m.resultFor < id && memoryCall(prefix[m.resultFor]!))));
}

// Don't use the label matcher to award a tie. Be conservative at internal page edges:
// the unseen character may be part of a larger name, e.g. 11.2.3 vs 1.2.3.
function containsCue(w: Window, cue: string) {
  for (let i = w.text.indexOf(cue); i >= 0; i = w.text.indexOf(cue, i + 1)) {
    const after = i + cue.length;
    if (i ? /[\w.-]/.test(w.text[i - 1]!) : w.start !== 0) continue;
    if (after === w.text.length && w.end < w.totalBytes) continue;
    if (w.text[after] === '.' && after + 1 === w.text.length && w.end < w.totalBytes) continue;
    if (!/^(?:[\w-]|\.\w)/.test(w.text.slice(after, after + 2))) return true;
  }
  return false;
}

function select(matches: Match[], prefer: boolean) {
  const sorted = [...matches].sort((a, b) => b.score - a.score ||
    (prefer ? Number(b.exact) - Number(a.exact) : 0) || a.id - b.id || a.start - b.start);
  const out: Match[] = [];
  let bytes = 0;
  for (const row of sorted) {
    if (out.some(r => r.id === row.id && r.start < row.end && row.start < r.end)) continue;
    if (bytes + row.end - row.start > EVIDENCE_BYTES) continue;
    bytes += row.end - row.start;
    out.push(row);
    if (out.length === EVIDENCE_PASSAGES) break;
  }
  return out;
}

export async function tiePair(prefix: readonly RecordText[], question: string, maxReadBytes?: number) {
  const pages: Window[] = [];
  const sources = prefix.map(m => ({ ...m, size: Buffer.byteLength(`${m.kind}: ${m.text}`) }));
  const memory: EvidenceMemory = { page(id, offset, maxBytes, allowance) {
    check(id >= 0 && id < prefix.length);
    const m = sources[id]!;
    const page = readSourcePage(m, offset, maxBytes, allowance);
    if (!excluded(prefix, id)) pages.push({ id, start: offset, end: offset + Buffer.byteLength(page.text), text: page.text, totalBytes: page.totalBytes });
    return { ...page, kind: m.kind, metadata: m.resultFor === undefined ? undefined : { resultFor: m.resultFor } };
  } };
  const read = () => gatherEvidence(memory, question, { upperBound: prefix.length, maxReadBytes });
  const result = await read();
  // Separate diagnostic. Never add warm passages to either arm of the cold comparison.
  let last = result;
  let extra = 0, extraBytes = 0, advances = 0;
  while (extra < 2 && last.explanation.omissions.includes('read-byte-limit')) {
    if (last.explanation.omissions.some(s => s.endsWith('time-limit') || indexLimit(s))) break;
    const prev = last.explanation.coverage.next;
    if (!prev || (!prev.id && !prev.offset)) break;
    last = await read();
    check(last.explanation.index.reused && last.explanation.snapshot.upperBound === prefix.length);
    extra++;
    extraBytes += last.explanation.coverage.readBytes;
    const next = last.explanation.coverage.next;
    if (next && next.id === prev.id && next.offset === prev.offset) break;
    check(!next || next.id > prev.id || (next.id === prev.id && next.offset > prev.offset));
    advances++;
    if (last.complete) break;
  }
  const trace = { extra, extraBytes, advances, last };
  // Fall back without promoting on incomplete calls. A spanning term needs the live stream matcher.
  const fallback = { control: result.passages, candidate: result.passages, matched: null, trace,
    omissions: result.explanation.omissions };
  if (!result.complete) return { ...fallback, status: 'incomplete' as const };
  if (result.terms.some(t => Buffer.byteLength(t) > EVIDENCE_CHUNK_BYTES / 2)) return { ...fallback, status: 'spanning' as const };
  check(pages.length === result.explanation.coverage.searchedChunks);
  const cue = oneIdentifier(question);
  const df = result.terms.map(() => 0);
  const found = [];
  for (const page of pages) {
    const lower = page.text.toLowerCase();
    const ids: number[] = [];
    result.terms.forEach((word, i) => {
      if (lower.includes(word)) { ids.push(i); df[i]!++; }
    });
    if (ids.length) found.push({ page, ids });
  }
  check(found.length === result.explanation.selection.matchedChunks);
  const weights = df.map(n => Math.log(1 + (pages.length - n + 0.5) / (n + 0.5)));
  const matched = found.map(({ page, ids }) => ({ ...page,
    score: ids.reduce((sum, i) => sum + weights[i]!, 0), exact: cue !== undefined && containsCue(page, cue) }));
  const control = select(matched, false);
  // Refuse drift instead of comparing the candidate with a weaker imitation of the real index.
  check(control.length === result.passages.length);
  control.forEach((r, i) => {
    const p = result.passages[i]!;
    check(p.id === r.id && p.start === r.start && p.end === r.end && p.text === r.text &&
      result.explanation.matches[i]!.score === r.score);
  });
  return { control, candidate: select(matched, true), matched, status: 'paired' as const, trace,
    omissions: result.explanation.omissions };
}

function totals() {
  return { requests: 0, oversized: 0, incomplete: 0, spanning: 0, available: 0, matchable: 0,
    control: 0, candidate: 0, firstControl: 0, firstCandidate: 0, wins: 0, losses: 0,
    noTerms: 0, readLimit: 0, indexLimit: 0, timeout: 0, partialHits: 0, tiedAtCut: 0, belowCut: 0,
    stores: 0, up: 0, down: 0, nonrecursive: 0, located: 0, snippetContains: 0, locatorOnly: 0, controlOnly: 0,
    displaced: 0, reordered: 0, controlBytes: 0, candidateBytes: 0,
    extra: 0, extraBytes: 0, advances: 0, completed: 0, gained: 0, lost: 0,
    stillAtReadLimit: 0, stoppedAtIndex: 0, stoppedAtIndexBytes: 0 };
}
type Panel = 'turn' | 'answerSupplied' | 'named';
type Request = { panel: Panel; end: number; question: string; literal: string; id?: number };
function* requests(h: History): Generator<Request> {
  for (const p of probes(h)) if (p.category === 'continuation') {
    const target = p.targets[0]!;
    yield { panel: 'turn', end: p.end, question: p.query, ...target };
    yield { panel: 'answerSupplied', end: p.end, question: target.literal, ...target };
  }
  let remaining = 4;
  for (let end = h.messages.length - 1; end >= 32 && remaining; end--) {
    const { text, kind } = h.messages[end]!;
    if (kind !== 'user' || text.length > EVIDENCE_QUESTION_CHARS) continue;
    const literal = oneIdentifier(text);
    if (!literal) continue;
    remaining--;
    yield { panel: 'named', end, question: text, literal };
  }
}

export async function tieScreen(histories: Iterable<History>) {
  const report = { turn: totals(), answerSupplied: totals(), named: totals(), readLimitedStores: 0 };
  for (const h of histories) {
    let limited = false;
    const changes = new Map<Panel, number>();
    for (const { panel, end, question, literal, id } of requests(h)) {
      const a = report[panel];
      a.requests++;
      if (question.length > EVIDENCE_QUESTION_CHARS) { a.oversized++; continue; }
      const prefix = h.messages.slice(0, end);
      const { control, candidate, matched, status, omissions, trace } = await tiePair(prefix, question);
      if (status !== 'paired') a[status]++;
      a.noTerms += Number(omissions.includes('no-query-terms'));
      a.readLimit += Number(omissions.includes('read-byte-limit'));
      a.indexLimit += Number(omissions.some(indexLimit));
      a.timeout += Number(omissions.some(s => s.endsWith('time-limit')));
      const valid = (i: number) => (id === undefined || i === id) && terms(prefix[i]!.text).has(literal);
      const owners = new Set<number>();
      prefix.forEach((_, i) => { if (valid(i)) owners.add(i); });
      a.available += Number(owners.size > 0);
      for (const i of owners) if (excluded(prefix, i)) owners.delete(i);
      a.nonrecursive += Number(owners.size > 0);
      const has = (w: Window) => {
        if ((id !== undefined && id !== w.id) || !w.text.includes(literal)) return false;
        const text = prefix[w.id]!.text;
        const raw = Buffer.from(text);
        check(raw.subarray(w.start, w.end).equals(Buffer.from(w.text)));
        return hit([{ start: w.id, n: 1, text: w.text, originalOffset: raw.subarray(0, w.start).toString().length }],
          { id: w.id, literal }, text);
      };
      const before = Number(control.some(has));
      const after = Number(candidate.some(has));
      if (omissions.includes('read-byte-limit')) {
        limited = true;
        const { last } = trace;
        a.extra += trace.extra;
        a.extraBytes += trace.extraBytes;
        a.advances += trace.advances;
        a.completed += Number(last.complete);
        const final = Number(last.passages.some(has));
        a.gained += Number(final > before);
        a.lost += Number(final < before);
        a.stillAtReadLimit += Number(last.explanation.omissions.includes('read-byte-limit'));
        a.stoppedAtIndex += Number(last.explanation.omissions.some(indexLimit));
        a.stoppedAtIndexBytes += Number(last.explanation.omissions.includes('index-byte-limit'));
      }
      // A known-identifier locator, not an answer or a same-cost passage comparison.
      if (panel !== 'turn') {
        const reader = { store: { messages: prefix } } as unknown as Memory;
        const { hits } = Memory.prototype.search.call(reader, literal, { limit: EVIDENCE_PASSAGES });
        const located = hits.some(r => owners.has(r.id));
        a.located += Number(located);
        a.snippetContains += Number(hits.some(r => owners.has(r.id) && r.snippet.includes(literal)));
        a.locatorOnly += Number(located && !before);
        a.controlOnly += Number(!located && before);
      }
      if (status === 'paired') {
        const best = matched.filter(has).reduce((score, w) => Math.max(score, w.score), 0);
        check(best > 0 || (!before && !after));
        a.matchable += Number(best > 0);
        if (!before && best > 0 && control.length === EVIDENCE_PASSAGES) {
          const cutoff = control.at(-1)!.score;
          a.tiedAtCut += Number(best === cutoff);
          a.belowCut += Number(best < cutoff);
        }
      } else a.partialHits += before;
      a.control += before;
      a.candidate += after;
      a.firstControl += Number(control.slice(0, 1).some(has));
      a.firstCandidate += Number(candidate.slice(0, 1).some(has));
      a.wins += Number(after > before);
      a.losses += Number(after < before);
      a.displaced += control.filter(w => !candidate.some(other => other === w)).length;
      a.reordered += Number(control.some((w, i) => candidate[i] !== w));
      for (const w of control) a.controlBytes += w.end - w.start;
      for (const w of candidate) a.candidateBytes += w.end - w.start;
      changes.set(panel, (changes.get(panel) ?? 0) + after - before);
    }
    report.readLimitedStores += Number(limited);
    for (const [panel, delta] of changes) {
      report[panel].stores++;
      report[panel].up += Number(delta > 0);
      report[panel].down += Number(delta < 0);
    }
  }
  return report;
}

if (import.meta.main) {
  try {
    check(process.argv.length === 4);
    console.log(JSON.stringify(await tieScreen(development(process.argv[2]!, process.argv[3]!))));
  } catch {
    console.error('Tie replay refused: check the frozen snapshot, passage limits and index parity.');
    process.exitCode = 1;
  }
}
