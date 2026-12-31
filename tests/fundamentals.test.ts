import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { distinct, hash, load, pin } from '../evals/fundamentals/snapshot.ts';
import { compare, development } from '../evals/fundamentals/replay.ts';
import { hit, prefix, probes } from '../evals/fundamentals/probes.ts';
import { windowed } from '../evals/fundamentals/window.ts';
import { expand, followup } from '../evals/fundamentals/followup.ts';
import { privateOutput } from '../evals/fundamentals/freeze.ts';
import { roundTwo } from '../evals/fundamentals/round2.ts';
import type { History } from '../evals/fundamentals/types.ts';

function history(): History {
  const messages: History['messages'] = Array.from({ length: 128 }, () => ({ kind: 'talk', text: 'no detail' }));
  messages[2] = { kind: 'echo', text: 'build the specialized widget from zulu.ts for staging' };
  messages[3] = { kind: 'echo', text: 'build first library from foobar.ts with custom encoding' };
  messages[4] = { kind: 'echo', text: 'unrepeatable environment config found in canary.toml' };
  messages[5] = { kind: 'echo', text: 'compile original archive inputs from build.rs in isolation' };
  messages[99] = { kind: 'user', text: 'How do I build the staging widget?' };
  messages[100] = { kind: 'tool', text: 'open zulu.ts AFTER_QUERY' };
  messages[110] = { kind: 'user', text: 'use the replacement branch target alpha.py instead' };
  messages[121] = { kind: 'talk', text: 'pending unresolved device release --never-go-ahead' };
  messages[122] = { kind: 'talk', text: 'extra details about secret.py here' };
  messages[123] = { kind: 'talk', text: 'export configuration section from sample.yaml here' };
  const nodes = new Map<string, string>();
  const view = messages.map((m, start) => {
    const text = `${m.kind}: ${m.text}`;
    nodes.set(`${start}:1`, text);
    return { start, n: 1, text };
  });
  for (let n = 2; n <= 128; n *= 2) for (let i = 0; i < 128; i += n) nodes.set(`${i}:${n}`, 'coarse');
  return { messages, view, nodes };
}

test('second screen compares the same cut and returns counts only', () => {
  const result = roundTwo([history()]);
  expect(result.turns.eligible).toBe(1);
  expect(result.turns.state - result.turns.control).toBe(result.turns.winsVsControl - result.turns.lossesVsControl);
  expect(JSON.stringify(result)).not.toMatch(/zulu|AFTER_QUERY|specialized/);
});

test('query expansion uses only bounded prior dialogue, not tool text or future turns', () => {
  const h = history();
  h.messages[97] = { kind: 'talk', text: 'specialized staging widget' };
  h.messages[98] = { kind: 'echo', text: 'omitted' };
  expect(expand('why', h.messages.slice(0, 99))).toBe('why detail specialized staging widget');
  const r = followup([h]);
  expect(r.eligible).toBe(1);
  expect(r.changed).toBe(1);
  expect(r.expanded - r.control).toBe(r.wonVsControl - r.lostVsControl);
});

test('exact identifiers require the correct range and token boundaries', () => {
  const target = { id: 4, literal: '1.2.3' };
  const found = (text: string, start = 4) => hit([{ start, n: 4, text }], target);
  expect(found('1.2.30 11.2.3 1.2.3-beta 1.2.3.4')).toBeFalse();
  expect(found('1.2.3', 0)).toBeFalse();
  expect(found('use 1.2.3.')).toBeTrue();
  const original = '11.2.3 then 1.2.3';
  const passage = { start: 4, n: 1, text: '1.2.3' };
  expect(hit([{ ...passage, originalOffset: 1 }], target, original)).toBeFalse();
  expect(hit([{ ...passage, originalOffset: 12 }], target, original)).toBeTrue();
});

test('historical control preserves leaves until the 128k node-text limit, then merges to 64k', () => {
  const h = history();
  const text = 'x'.repeat(512);
  h.nodes.clear(); // Only the pair summaries in this fixture are built.
  h.messages = Array.from({ length: 252 }, () => ({ kind: 'echo', text }));
  for (let i = 0; i < 252; i++) h.nodes.set(`${i}:1`, text);
  for (let i = 0; i < 252; i += 2) h.nodes.set(`${i}:2`, 'parent');
  expect(prefix(h, 129).view).toHaveLength(129);
  expect(prefix(h, 250).view).toHaveLength(250);
  const after = prefix(h, 251).view;
  expect(after[0]!.n).toBe(2);
  expect(after.reduce((n, p) => n + Buffer.byteLength(p.text), 0)).toBeLessThanOrEqual(64_000);
  expect(after.reduce((n, p) => n + p.n, 0)).toBe(251);
});

test('freeze refuses tracked destinations and traversal', () => {
  expect(() => privateOutput('evals/fundamentals/private.json')).toThrow();
  expect(() => privateOutput('.verify/fundamentals-t/../../index.json')).toThrow();
});

test('deterministic masked probes and real continuation exclude all future records', () => {
  const h = history();
  const cases = probes(h);
  expect(cases).toEqual(probes({ messages: h.messages }));
  for (const p of cases) for (const t of p.targets) expect(p.query).not.toContain(t.literal);
  expect(cases.find(p => p.category === 'distant')?.targets).toHaveLength(2);
  const p = cases.find(p => p.category === 'continuation')!;
  expect(p.end).toBe(99);
  expect(p.targets).toEqual([{ id: 2, literal: 'zulu.ts' }]);
  const before = prefix(h, p.end);
  expect(before.messages.length).toBe(99);
  expect(before.nodes.has('0:128')).toBeFalse();
  expect(JSON.stringify([...before.nodes.values()])).not.toContain('AFTER_QUERY');
  expect(JSON.stringify(before)).not.toContain(p.query);
  const seen = new Set<string>();
  expect(distinct(h, seen)).toBeTrue();
  expect(distinct(h, seen)).toBeFalse();
});

test('compare reports paired outcomes only, counts both targets, and keeps missing controls separate', () => {
  const result = compare([history()]);
  const r = result.results.cued.A;
  expect(r.n).toBeGreaterThan(1);
  expect(r.found).toBe(r.n);
  expect(result.results.cued.E.found).toBe(r.n);
  expect(result.widths[0]!.present).toBe(r.n + 1);
  expect(result.widths[1]!.lost).toBe(r.n + 1);
  expect(result.results.continuation.A.n).toBe(1);
  expect(result.results.absent).toBeUndefined();
  expect(result.totals.canaryLeaks).toBe(0);
  expect(JSON.stringify(result)).not.toMatch(/zulu|secret.py|AFTER_QUERY|specialized/);
});

test('pins check journal bytes and tiling, refuse tampering and never open reserve files', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fundamentals-')));
  try {
    for (const stream of ['main', 'tree']) mkdirSync(join(dir, stream));
    const row = { i: 0, kind: 'talk', text: '☀', size: 9 };
    const file = join(dir, 'main/2026-01-01.jsonl');
    writeFileSync(file, JSON.stringify(row) + '\n');
    writeFileSync(join(dir, 'tree/2026-01-01.jsonl'), JSON.stringify({ l: 0, i: 0, text: 'talk: ☀', size: 9 }) + '\n');
    writeFileSync(join(dir, 'view.json'), JSON.stringify({ length: 1, version: 2, compacting: false, parts: [[0, 0]] }));
    const before = statSync(file).mtimeMs;
    const s = pin(dir);
    const h = load(s);
    expect(statSync(file).mtimeMs).toBe(before);
    expect(h.view[0]!.text).toBe('talk: ☀');
    expect(() => load({ ...s, parts: [[0, 1]] })).toThrow();
    expect(() => load({ ...s, files: s.files.map(f => ({ ...f, digest: 'bad' })) })).toThrow();
    const path = join(dir, 'pins');
    const data = JSON.stringify([{ split: 'reserve', snapshot: null }, { split: 'development', snapshot: s, probesDigest: hash(JSON.stringify(probes(h))) }]);
    writeFileSync(path, data);
    expect([...development(path, hash(data))]).toEqual([h]);
    expect(() => [...development(path, 'bad')]).toThrow();
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test('window omits undated rows, excludes end, and never returns arbitrary labels', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fundamentals-')));
  try {
    const at = new Date(100).toISOString();
    writeFileSync(join(dir, 'metrics.jsonl'), [ {}, { at: '1970-01-01Z' }, { at: '2026-02-30T00:00:00Z' }, { at, type: 'store-write', error: 'sensitive' },
      { at, type: 'store-close', errors: 1 }, { at: new Date(101).toISOString() } ].map(row => JSON.stringify(row)).join('\n'));
    const w = windowed([dir], 100, 101);
    expect(w.coverage).toMatchObject({ invalid: 3, outside: 1, matched: 2 });
    expect(w.storage).toEqual({ writesFailed: 1, closes: 1, closesWithErrors: 1 });
    expect(JSON.stringify(w)).not.toContain('sensitive');
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

import { sourceScreen } from '../evals/fundamentals/source.ts';
test('cold evidence lookup reports counts only at the historical cutoff', async () => {
  const c = await sourceScreen([history()]);
  expect(c.turns).toBe(1);
  expect(c.correctRecord).toBe(1);
  expect(c.anyRecord).toBe(1);
  expect(c.noOverlap + c.overlapMiss + c.incompleteMiss + c.literal).toBe(c.turns);
  expect(c.literal).toBe(1);
  expect(Object.values(c).every(Number.isSafeInteger)).toBe(true);
});
