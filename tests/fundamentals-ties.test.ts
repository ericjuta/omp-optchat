import { expect, test } from 'bun:test';
import { tiePair, tieScreen } from '../evals/fundamentals/ties.ts';
import type { RecordText } from '../evals/fundamentals/types.ts';

const echo = (text: string): RecordText => ({ kind: 'echo', text });
const decoys = Array.from({ length: 8 }, (_, i) => echo(`archive-${i}-ledger.toml backup`));

test('whole identifier can break an eight-way tie, but never a higher lexical score', async () => {
  const prefix = [...decoys, echo('📚 apply ledger.toml.')];
  const { control, candidate } = await tiePair(prefix, 'ledger.toml');
  expect(control.map(r => r.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(candidate.map(r => r.id)).toEqual([8, 0, 1, 2, 3, 4, 5, 6]);
  const stronger = await tiePair(prefix, 'ledger.toml backup');
  expect(stronger.candidate).toEqual(stronger.control);
  expect(stronger.candidate).toHaveLength(8);
});

test('counterexample: a stale exact match displaces the controlling correction', async () => {
  const correction: RecordText = { kind: 'user', text: 'Correction: the ledger TOML file must NOT ship.' };
  const pair = await tiePair([...decoys.slice(0, 7), correction, echo('Stale release note: ship ledger.toml')], 'ledger.toml');
  expect(pair.control.some(r => r.text === correction.text)).toBe(true);
  expect(pair.candidate.some(r => r.text === correction.text)).toBe(false);
  expect(pair.candidate[0]!.text).toContain('Stale');
});

test('no cue, conflicting cues, or absent exact matches preserve the control', async () => {
  for (const q of ['which ledger?', 'ledger.toml and archive.toml', 'ledger.toml']) {
    const pair = await tiePair([...decoys, echo('ledger.toml.bak'), echo('ledger.toml-v2')], q);
    expect(pair.candidate).toEqual(pair.control);
  }
});

test('internal page edges cannot create a filename from part of a longer name', async () => {
  const partial = 'x'.repeat(1024) + 'ledger.toml';
  const cutoff = ' '.repeat(2048 - 'ledger.toml'.length) + 'ledger.toml.bak';
  const pair = await tiePair([...decoys, echo(partial), echo(cutoff)], 'ledger.toml');
  expect(pair.matched?.length).toBeGreaterThan(8);
  expect(pair.candidate).toEqual(pair.control);
});

test('linked replies and marked memory output are not candidates', async () => {
  const pair = await tiePair([{ kind: 'tool', text: 'zoom {"id":0}' },
    { ...echo('ledger.toml'), resultFor: 0 }, echo('[optchat evidence] ledger.toml'), ...decoys], 'ledger.toml');
  expect(pair.matched).toHaveLength(8);
  expect(pair.candidate.every(p => p.id >= 3)).toBe(true);
  const messages: RecordText[] = [{ kind: 'tool', text: 'zoom {"id":0}' },
    { ...echo('ledger.toml'), resultFor: 0 }, ...Array.from({ length: 32 }, () => echo('quiet')),
    { kind: 'user', text: 'ledger.toml' }];
  const { named } = await tieScreen([{ messages, view: [], nodes: new Map() }]);
  expect(named).toMatchObject({ available: 1, nonrecursive: 0, located: 0, control: 0, candidate: 0 });
});

test('an identifier with no searchable terms cannot cause promotion', async () => {
  const pair = await tiePair([echo('1.2.3')], '1.2.3');
  expect(pair.status).toBe('incomplete');
  expect(pair.control).toHaveLength(0);
  expect(pair.candidate).toEqual(pair.control);
});

test('read-limited replay retains the cold comparison and stops after two extra calls', async () => {
  const prefix = [echo('quiet'), echo('quiet'), echo('ledger.toml')];
  const cold = await tiePair(prefix, 'ledger.toml', 2048);
  expect(cold.status).toBe('incomplete');
  expect(cold.control).toHaveLength(0);
  expect(cold.candidate).toHaveLength(0);
  expect(cold.trace).toMatchObject({ advances: 2, extra: 2, extraBytes: 16, last: { complete: true } });
  expect(cold.trace.last.passages.map(p => p.id)).toEqual([2]);
  const partial = await tiePair([echo('quiet'), ...prefix], 'ledger.toml', 2048);
  expect(partial.trace).toMatchObject({ advances: 2, extra: 2, last: { complete: false } });
  expect(partial.trace.last.passages).toHaveLength(0);
  expect((await tiePair(prefix, 'ledger.toml', 0)).trace.extra).toBe(0);
});

test('select requests without looking ahead or requiring a prior source, emit counts only', async () => {
  const messages = Array.from({ length: 40 }, () => echo('quiet'));
  messages.push(...decoys, echo('ledger.toml'), { kind: 'user', text: 'ledger.toml' },
    { kind: 'user', text: 'unknown.toml' }, echo('unknown.toml'));
  const report = await tieScreen([{ messages, view: [], nodes: new Map() }]);
  expect(report.named).toMatchObject({ requests: 2, available: 1, matchable: 1, control: 0, candidate: 1,
    wins: 1, losses: 0, up: 1, down: 0, stores: 1, located: 1, locatorOnly: 1, tiedAtCut: 1 });
  expect(JSON.stringify(report)).not.toMatch(/ledger|toml|quiet/);
});
