import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { EVIDENCE_MARK } from '../src/system1/evidence.ts';
import { resume, selectSources, targets, visible } from '../evals/fundamentals/resume.ts';
import { coverage, examples } from '../evals/fundamentals/sets.ts';
import { hash } from '../evals/fundamentals/snapshot.ts';
import type { History, RecordText } from '../evals/fundamentals/types.ts';

const user = (text: string): RecordText => ({ kind: 'user', text });
const talk = (text: string): RecordText => ({ kind: 'talk', text });
const recent = [user('first'), user('second'), user('third')];

test('mix preserves the top four, fills once per range, then refills by rank', async () => {
  const rows = [...Array.from({ length: 8 }, () => talk('quartz')), ...recent];
  const r = await selectSources(rows, 'quartz');
  expect(r.cold.map(p => p.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(r.mix.map(p => p.id)).toEqual([0, 1, 2, 3, 10, 9, 4, 5]);
  expect(r.recent.map(p => p.id)).toEqual([10, 9, 8, 7, 6, 5, 4, 3]);
  const same = await selectSources([user('quartz'), ...rows.slice(0, 8)], 'quartz');
  expect(same.mix).toEqual(same.cold);
});

test('only whole UTF-8 pages can enter the tail; skip recursive calls and results', async () => {
  const r = await selectSources([
    user('🌳'.repeat(512)), user('🌳'.repeat(512) + 'x'),
    { kind: 'tool', text: 'zoom {}' }, { kind: 'echo', text: 'recursion', resultFor: 2 },
    { kind: 'echo', text: `${EVIDENCE_MARK} marked` }, { kind: 'echo', text: 'unlinked' },
    { kind: 'tool', text: 'build' }, { kind: 'echo', text: 'done', resultFor: 6 },
  ], 'unrelated');
  expect(r.mix.map(p => p.id)).toEqual([0, 7]);
  expect(r.recent.map(p => p.id)).toEqual([7, 6, 5, 0]);
  expect(r.mix[0]!.end).toBe(2048);
});

test('incomplete and termless calls do not backfill from originals', async () => {
  const limited = await selectSources(recent, 'third', 0);
  const empty = await selectSources(recent, '?!');
  expect(limited.partial).toBe(true);
  expect(empty.termless).toBe(true);
  for (const r of [limited, empty]) {
    expect(r.mix).toEqual(r.cold);
    expect(r.recent).toEqual(r.cold);
  }
});

test('measure bytes after the target, not its own size; quotes must come from the covering line', () => {
  const records = [user('keep format'), talk('🌳'.repeat(31999)), user('only')];
  expect(targets(records)).toEqual({ latest: 2, older: 0 });
  records[1] = talk('🌳'.repeat(31998));
  expect(targets(records)).toEqual({ latest: 2, older: -1 });
  const view = [{ start: 0, n: 2, text: 'user: keep format' }, { start: 2, n: 1, text: 'other' }];
  expect(visible(view, 0, 'keep\nformat')).toEqual({ quote: true, trimmed: true, leaf: false });
  expect(visible(view, 2, 'keep format')).toEqual({ quote: false, trimmed: false, leaf: true });
  expect(visible(view, 2, 'other ')).toEqual({ quote: false, trimmed: true, leaf: true });
});

test('pinned queue withholds the request and future, separates view overlap, and refuses drift', async () => {
  const messages = [user('Keep the original instruction'), user('what to work on next'), talk('what to work on next')];
  const h: History = { messages, view: [], nodes: new Map([['0:1', 'user: Keep the original instruction']]) };
  const rows = [{ store: 0, cut: 1, prefix: hash(JSON.stringify(messages.slice(0, 2))) }];
  const digest = hash(JSON.stringify({ digest: 'fixture', seed: 'resume-dev-1', rows }));
  const sample = await resume([h], 'fixture', digest);
  expect(sample.all.latest).toMatchObject({ n: 1, view: 1, mix: 1, addedMix: 0 });
  expect(sample.longUnique.n).toBe(1);
  expect(sample.active.latest).toMatchObject({ histories: 1, fits: 1, fitsActiveUnquoted: 0, tied: 1 });
  expect(JSON.stringify(sample)).not.toContain('original instruction');
  messages[2] = talk('future canary');
  expect(await resume([h], 'fixture', digest)).toEqual(sample);
  messages[1] = user('a different historical request');
  await expect(resume([h], 'fixture', digest)).rejects.toThrow();
});

test('a termless request counts as fallback, not an independent recency trial', async () => {
  const messages = [user('Use ' + 'x'.repeat(2048)), user('?')];
  const h: History = { messages, view: [], nodes: new Map([['0:1', 'summary']]) };
  const rows = [{ store: 0, cut: 1, prefix: hash(JSON.stringify(messages)) }];
  const digest = hash(JSON.stringify({ digest: 'fixture', seed: 'resume-dev-1', rows }));
  const sample = await resume([h], 'fixture', digest);
  expect(sample.all.latest).toMatchObject({ n: 1, fallback: 1, fits: 0 });
  expect(sample.active.latest.n).toBe(0);
  expect(sample.longUnique.latest.n).toBe(0);
});

test('synthetic references are valid and the two equally applicable instructions surface only together in cold results', async () => {
  const doc = readFileSync(new URL('../evals/fundamentals/stress.md', import.meta.url), 'utf8');
  expect(() => examples(doc.replace('echo→5', 'echo→6'))).toThrow();
  expect(() => examples(doc.replace('3 + 10.', '3 + 99.'))).toThrow();
  const short = await coverage('tasks'), longer = await coverage('stress');
  expect(short.filter(r => !r.cold.length)).toHaveLength(3);
  expect(short.filter(r => !r.mix.length && !r.recent.length)).toHaveLength(6);
  expect(longer[2]).toEqual({ cold: [], mix: [9], recent: [4] });
  // The passing result is present, but not the call that identifies the board.
  expect(longer[3]!.mix).toEqual([11]);
  expect(longer.filter(r => !r.mix.length)).toHaveLength(1);
  expect(longer.filter(r => !r.cold.length)).toHaveLength(2);
  expect(longer.filter(r => !r.recent.length)).toHaveLength(0);
});
