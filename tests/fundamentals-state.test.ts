import { expect, test } from 'bun:test';
import { allocate, render } from '../evals/fundamentals/policies.ts';
import { state } from '../evals/fundamentals/state.ts';
import type { History, RecordText } from '../evals/fundamentals/types.ts';

function fixture(messages: RecordText[], width = 64): History {
  const view = messages.map((_, start) => ({ start, n: 1, text: `line ${start}`.padEnd(width, '.') }));
  const nodes = new Map<string, string>();
  for (let i = 0; i + 1 < view.length; i += 2) nodes.set(`${i}:2`, `pair ${i}\r\n水`);
  return { messages, view, nodes };
}

function originals(h: History, query: string) {
  const { A, B } = allocate(h, query);
  const ctx = state(h, query);
  const prefix = B!.pieces.filter(p => p.originalOffset === undefined);
  expect(ctx.pieces.slice(0, prefix.length)).toEqual(prefix);
  let frame = render(prefix);
  const encoder = new TextEncoder();
  expect(ctx.prefixBytes).toBe(encoder.encode(frame).length);
  const clips = ctx.pieces.slice(prefix.length);
  for (const { start, n, text, originalOffset: offset } of clips) {
    const source = h.messages[start];
    expect(n).toBe(1);
    expect(offset!).toBeGreaterThanOrEqual(0);
    expect(text.length).toBeGreaterThan(0);
    expect(text.isWellFormed()).toBe(true);
    expect(text).toBe(source.text.slice(offset!, offset! + text.length));
    frame += `\n[original ${start} ${source.kind}]\n${text}`;
  }
  expect(ctx.bytes).toBe(encoder.encode(frame).length);
  expect(ctx.bytes).toBeLessThanOrEqual(Math.min(A!.bytes, 128_000));
  return clips;
}

test('a continuation follows the last file touch back to a pathless result, not matching dialogue', () => {
  const h = fixture([
    { kind: 'tool', text: 'read {"path":"src/queue.ts"}' },
    { kind: 'echo', text: 'acknowledge after flush\r\nretry twice' },
    { kind: 'tool', text: 'read {"path":"other/queue.ts"}' },
    { kind: 'echo', text: 'continue with that '.repeat(100) },
    { kind: 'user', text: 'back to the first task' },
    { kind: 'tool', text: 'edit {"path":"./src/queue.ts:21"}' },
    { kind: 'talk', text: 'continue with that '.repeat(100) },
  ]);
  const before = structuredClone(h);
  const clips = originals(h, 'continue with that');
  expect(clips[0]).toEqual({ start: 1, n: 1, originalOffset: 0, text: h.messages[1].text });
  expect(originals(h, 'continue with that')).toEqual(clips);
  expect(h).toEqual(before);
  h.messages[5].text = 'edit {"path":"other/queue.ts"}';
  expect(originals(h, 'continue with that')[0].start).toBe(3);
  expect(originals(h, 'resume src/queue.ts')[0].start).toBe(1);
  h.messages[0].text = 'bash {"command":"make test"}';
  h.messages[1].text = 'src/bootstrap.ts: expected 98, got 54';
  h.messages[5].text = 'edit src/bootstrap.ts';
  expect(originals(h, 'continue')[0].start).toBe(1);
});

test('a companion tool in the same turn links older work even after the working set changes', () => {
  const h = fixture([
    { kind: 'tool', text: 'bash {"command":"bun test tests/limits.ts"}' },
    { kind: 'work', text: 'ceiling was 17' },
    { kind: 'user', text: 'check both' },
    { kind: 'tool', text: 'read src/quota.ts' },
    { kind: 'echo', text: 'ok' },
    { kind: 'tool', text: 'read tests/limits.ts' },
    { kind: 'echo', text: 'ok' },
    ...Array.from({ length: 8 }, (_, i) => ({ kind: 'user' as const, text: `switch to pkg/${i}.ts` })),
  ]);
  expect(originals(h, 'resume quota.ts').map(p => p.start)).toContain(1);
  h.messages[4] = { kind: 'user', text: 'unrelated task' };
  expect(originals(h, 'resume quota.ts').map(p => p.start)).not.toContain(1);
});

test('a repeated command links its result without equating all bash calls', () => {
  const h = fixture([
    { kind: 'tool', text: 'bash {"command":"make check"}' },
    { kind: 'echo', text: 'required version 91' },
    { kind: 'tool', text: 'bash {"command":"make docs"}' },
    { kind: 'echo', text: 'not relevant '.repeat(100) },
    { kind: 'tool', text: 'bash {"command":"make check"}' },
  ]);
  expect(originals(h, 'try again')[0].start).toBe(1);
});

test('clips around a buried path preserve exact offsets, labels and multibyte boundaries', () => {
  for (let width = 52; width < 56; width++) {
    const h = fixture([
      { kind: 'work', text: 'İ𝄞'.repeat(500) + ' src/clock.ts\r\n水 ' + '𝄞'.repeat(500) },
      { kind: 'tool', text: 'read src/clock.ts' },
    ], width);
    const [clip] = originals(h, 'continue');
    expect(clip.start).toBe(0);
    expect(clip.originalOffset).toBeGreaterThan(0);
    expect(clip.text).toContain('src/clock.ts\r\n水');
  }
});

test('the persisted end bounds lookup; no reserve means no supplement', () => {
  const h = fixture([{ kind: 'tool', text: 'read a.ts' }, { kind: 'echo', text: 'prior output' }]);
  Object.defineProperty(h.messages, 2, { get() { throw new Error('past cutoff'); } });
  expect(originals(h, 'continue')[0].text).toBe('prior output');
  h.nodes.clear();
  expect(state(h, 'continue')).toEqual(allocate(h, '').A!);
  expect(state(fixture([]), '').pieces).toEqual([]);
});
