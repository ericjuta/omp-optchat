import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { distinct, hash, load, pin } from '../evals/fundamentals/snapshot.ts';
import { compare, development } from '../evals/fundamentals/replay.ts';
import { hit, prefix, probes } from '../evals/fundamentals/probes.ts';
import { windowed } from '../evals/fundamentals/window.ts';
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

test('exact identifiers require the correct range and token boundaries', () => {
  const target = { id: 4, literal: '1.2.3' };
  const found = (text: string, start = 4) => hit([{ start, n: 4, text }], target);
  expect(found('1.2.30 11.2.3 1.2.3-beta 1.2.3.4')).toBeFalse();
  expect(found('1.2.3', 0)).toBeFalse();
  expect(found('use 1.2.3.')).toBeTrue();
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
    writeFileSync(join(dir, 'metrics.jsonl'), [ {}, { at, type: 'store-write', error: 'sensitive' },
      { at, type: 'store-close', errors: 1 }, { at: new Date(101).toISOString() } ].map(row => JSON.stringify(row)).join('\n'));
    const w = windowed([dir], 100, 101);
    expect(w.coverage).toMatchObject({ invalid: 1, outside: 1, matched: 2 });
    expect(w.storage).toEqual({ writesFailed: 1, closes: 1, closesWithErrors: 1 });
    expect(JSON.stringify(w)).not.toContain('sensitive');
  } finally { rmSync(dir, { force: true, recursive: true }); }
});
