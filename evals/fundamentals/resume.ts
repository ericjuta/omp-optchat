// Offline only. Never export private transcripts, selected turns, source IDs or hashes of individual records.
import { readSourcePage } from '../../src/source-page.ts';
import { EVIDENCE_BYTES, EVIDENCE_PASSAGES, EVIDENCE_PASSAGE_BYTES, EVIDENCE_QUESTION_CHARS,
  gatherEvidence, type EvidencePassage } from '../../src/system1/evidence.ts';
import { render } from './policies.ts';
import { prefix } from './probes.ts';
import { development } from './replay.ts';
import { check, hash } from './snapshot.ts';
import { excluded } from './ties.ts';
import type { History, Piece, RecordText } from './types.ts';

type Passages = readonly EvidencePassage[];
const arms = ['cold', 'mix', 'recent'] as const;
const size = (list: Passages) => list.reduce((n, p) => n + p.end - p.start, 0);
const same = (a: EvidencePassage, b: EvidencePassage) => a.id === b.id && a.start === b.start && a.end === b.end;

// All three selections use the same cold traversal. Retain only a bounded tail of whole pages.
export async function selectSources(records: readonly RecordText[], question: string, maxReadBytes?: number) {
  const users: EvidencePassage[] = [], results: EvidencePassage[] = [], tail: EvidencePassage[] = [];
  const sources = records.map(m => ({ ...m, size: Buffer.byteLength(`${m.kind}: ${m.text}`) }));
  const result = await gatherEvidence({ page(id, offset, maxBytes, allowance) {
    check(id >= 0 && id < records.length);
    const m = sources[id]!;
    const page = readSourcePage(m, offset, maxBytes, allowance);
    if (!offset && page.next === null && page.text.trim() && !excluded(records, id)) {
      const p = { id, kind: m.kind, start: 0, end: page.totalBytes, totalBytes: page.totalBytes, text: page.text, complete: true };
      tail.unshift(p);
      if (tail.length > EVIDENCE_PASSAGES) tail.pop();
      const linked = m.kind === 'echo' && m.resultFor !== undefined && m.resultFor < id && records[m.resultFor]?.kind === 'tool';
      const lane = m.kind === 'user' ? users : linked ? results : null;
      if (lane) {
        lane.unshift(p);
        if (lane.length > 2) lane.pop();
      }
    }
    return { ...page, kind: m.kind, metadata: m.resultFor === undefined ? undefined : { resultFor: m.resultFor } };
  } }, question, { upperBound: records.length, maxReadBytes });
  const cold = result.passages;
  const fallback = !result.complete || result.terms.length === 0;
  const mix = cold.slice(0, 4);
  if (!fallback) for (const p of [...users, ...results, ...cold.slice(4)]) {
    if (mix.length === EVIDENCE_PASSAGES) break;
    if (!mix.some(other => same(other, p))) mix.push(p);
  }
  const panels = { cold, mix: fallback ? cold : mix, recent: fallback ? cold : tail };
  for (const list of Object.values(panels)) {
    check(list.length <= EVIDENCE_PASSAGES && size(list) <= EVIDENCE_BYTES);
    list.forEach((p, i) => {
      check(p.id >= 0 && p.id < records.length && !excluded(records, p.id));
      const m = records[p.id]!;
      check(m.kind === p.kind && p.totalBytes === Buffer.byteLength(m.text));
      check(p.start >= 0 && p.end <= p.totalBytes && p.end - p.start <= EVIDENCE_PASSAGE_BYTES);
      check(p.complete === (p.start === 0 && p.end === p.totalBytes));
      check(Buffer.from(m.text).subarray(p.start, p.end).equals(Buffer.from(p.text)));
      check(!list.slice(0, i).some(other => other.id === p.id && other.start < p.end && p.start < other.end));
    });
  }
  return { ...panels, partial: !result.complete, termless: !result.terms.length };
}

type Selection = Awaited<ReturnType<typeof selectSources>>;
const directive = /\b(keep|must|never|use|only|require|enable|disable|always)\b/i;
const skip = /password|credential|private key|bearer|secret|api[_ -]?key|https?:|@|token/i;

export function targets(records: readonly RecordText[]) {
  let bytes = 0, latest = -1, older = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    const m = records[i]!;
    if (m.kind === 'user' && directive.test(m.text)) {
      if (latest < 0) latest = i;
      if (bytes >= 128_000) { older = i; break; }
    }
    bytes += Buffer.byteLength(m.text);
  }
  return { latest, older };
}

const stats = () => ({ n: 0, histories: 0, fallback: 0, fits: 0, fitsActiveUnquoted: 0,
  view: 0, trimmed: 0, leaf: 0, quotedLeaf: 0, coldKeyword: 0, cold: 0, mix: 0, recent: 0,
  addedCold: 0, addedMix: 0, addedRecent: 0, wins: 0, losses: 0, up: 0, down: 0, tied: 0 });
const panel = () => ({ n: 0, partial: 0, termless: 0, fallback: 0, overViewCap: 0, human: 0, directive: 0,
  coldBytes: 0, mixBytes: 0, recentBytes: 0, displacedCalls: 0, displacedRanges: 0, displacedBytes: 0,
  latest: stats(), older: stats() });
const kinds = ['latest', 'older'] as const;
const groups = ['all', 'active', 'longUnique'] as const;

// An exact quote in the source's own covering line is visible. A paraphrase or nearby keyword is not enough.
export function visible(view: Piece[], id: number, text: string) {
  const line = view.find(p => p.start <= id && id < p.start + p.n);
  check(line !== undefined);
  const flatten = (s: string) => s.replace(/\r\n?|\n/g, ' ');
  const shown = flatten(line.text), target = flatten(text);
  return { quote: shown.includes(target), trimmed: shown.includes(target.trim()), leaf: line.n === 1 };
}

function measure(out: ReturnType<typeof panel>, source: History, ids: ReturnType<typeof targets>, r: Selection) {
  out.n++;
  out.partial += +r.partial;
  out.termless += +r.termless;
  out.fallback += +(r.partial || r.termless);
  out.human += +r.cold.some(p => p.kind === 'user');
  out.directive += +r.cold.some(p => p.kind === 'user' && directive.test(p.text));
  out.coldBytes += size(r.cold);
  out.mixBytes += size(r.mix);
  out.recentBytes += size(r.recent);
  const lost = r.cold.filter(p => !r.mix.some(other => same(other, p)));
  out.displacedCalls += +(lost.length > 0);
  out.displacedRanges += lost.length;
  out.displacedBytes += size(lost);
  // Do not count oversized reconstructed views as feasible paired cases.
  if (Buffer.byteLength(render(source.view)) > 128_000) { out.overViewCap++; return; }
  for (const kind of kinds) {
    const id = ids[kind];
    if (id < 0) continue;
    const cell = out[kind];
    const text = source.messages[id]!.text;
    const { quote, trimmed, leaf } = visible(source.view, id, text);
    const fits = Buffer.byteLength(text) <= EVIDENCE_PASSAGE_BYTES;
    cell.n++;
    cell.fallback += +(r.partial || r.termless);
    cell.fits += +fits;
    cell.fitsActiveUnquoted += +(fits && !r.partial && !r.termless && !quote);
    cell.view += +quote;
    cell.trimmed += +trimmed;
    cell.leaf += +leaf;
    cell.quotedLeaf += +(leaf && quote);
    cell.coldKeyword += +r.cold.some(p => p.id === id && directive.test(p.text));
    const has = (ps: Passages) => ps.some(p => p.id === id && p.complete);
    for (const arm of arms) cell[arm] += +has(r[arm]);
    if (!quote) {
      cell.addedCold += +has(r.cold);
      cell.addedMix += +has(r.mix);
      cell.addedRecent += +has(r.recent);
      cell.wins += +(has(r.mix) && !has(r.cold));
      cell.losses += +(has(r.cold) && !has(r.mix));
    }
  }
}

// Reproduce the local triage queue in memory, checking its exact order and full digest before reporting.
export async function resume(histories: Iterable<History>, digest: string, queueDigest: string) {
  const seed = 'resume-dev-1', rows = [], seen = new Set<string>(), questions = new Set<string>();
  const panels = { all: panel(), active: panel(), longUnique: panel() };
  let store = 0, duplicate = 0, short = 0, flagged = 0, noTarget = 0, oversized = 0, represented = 0;
  for (const h of histories) {
    const cuts = h.messages.flatMap((m, cut) => cut && m.kind === 'user' && m.text.trim()
      ? [{ cut, key: hash(`${seed}:${store}:${cut}`) }] : []).sort((a, b) => a.key.localeCompare(b.key));
    const before = groups.map(g => structuredClone(panels[g]));
    let used = 0;
    for (const { cut } of cuts) {
      if (used === 3) break;
      const pin = hash(JSON.stringify(h.messages.slice(0, cut + 1)));
      if (seen.has(pin)) continue;
      seen.add(pin);
      rows.push({ store, cut, prefix: pin });
      used++;
      const q = h.messages[cut]!.text;
      const t = q.trim().toLowerCase().replace(/\s+/g, ' ');
      const repeat = questions.has(t), brief = t.split(' ').length <= 3;
      duplicate += +repeat;
      short += +brief;
      questions.add(t);
      if (skip.test(t)) { flagged++; continue; }
      const ids = targets(h.messages.slice(0, cut));
      if (ids.latest < 0) { noTarget++; continue; }
      if (q.length > EVIDENCE_QUESTION_CHARS) { oversized++; continue; }
      const source = prefix(h, cut);
      const r = await selectSources(source.messages, q);
      measure(panels.all, source, ids, r);
      if (!r.partial && !r.termless) measure(panels.active, source, ids, r);
      if (!repeat && !brief) measure(panels.longUnique, source, ids, r);
    }
    if (before[0]!.n !== panels.all.n) represented++;
    groups.forEach((g, i) => {
      for (const k of kinds) {
        const now = panels[g][k], prev = before[i]![k];
        if (now.n === prev.n) continue;
        now.histories++;
        const delta = now.wins - prev.wins - now.losses + prev.losses;
        now[delta > 0 ? 'up' : delta < 0 ? 'down' : 'tied']++;
      }
    });
    store++;
  }
  check(rows.length > 0 && hash(JSON.stringify({ digest, seed, rows })) === queueDigest);
  return { stores: store, turns: rows.length, duplicate, short, flagged, noTarget, oversized, represented, ...panels };
}

if (import.meta.main) {
  try {
    check(process.argv.length === 5);
    const [, , path, digest, queue] = process.argv;
    console.log(JSON.stringify(await resume(development(path!, digest!), digest!, queue!)));
  } catch {
    console.error('Resume screen refused: check frozen input, queue and passage bounds.');
    process.exitCode = 1;
  }
}
