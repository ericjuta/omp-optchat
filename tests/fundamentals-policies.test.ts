import { expect, test } from 'bun:test';
import { allocate, render } from '../evals/fundamentals/policies.ts';
import type { History, Piece } from '../evals/fundamentals/types.ts';

const variants = ['B', 'C', 'D', 'R'] as const;
const bytes = (s: string) => new TextEncoder().encode(s).length;

function fixture(texts: string[], width = 100): History {
  const messages = texts.map(text => ({ kind: 'talk' as const, text }));
  const view = texts.map((_, start) => ({ start, n: 1, text: `line ${start}`.padEnd(width, '.') }));
  const nodes = new Map(view.map(p => [`${p.start}:1`, p.text]));
  for (let i = 0; i + 1 < texts.length; i += 2) nodes.set(`${i}:2`, `pair ${i}`);
  return { messages, view, nodes };
}

// Reconstruct the framing independently of the policy's running totals.
function checkContexts(h: History, result: ReturnType<typeof allocate>, prefix: Piece[]) {
  const frame = render(prefix);
  for (const key of variants) {
    const ctx = result[key]!;
    expect(ctx.pieces.slice(0, prefix.length)).toEqual(prefix);
    expect(ctx.prefixBytes).toBe(bytes(frame));
    let serialized = frame;
    for (const { start, n, text } of ctx.pieces.slice(prefix.length)) {
      expect(n).toBe(1);
      expect(text.length).toBeGreaterThan(0);
      expect(text.isWellFormed()).toBe(true);
      expect(h.messages[start].text).toContain(text);
      serialized += `\n[original ${start} ${h.messages[start].kind}]\n${text}`;
    }
    expect(ctx.bytes).toBe(bytes(serialized));
    expect(ctx.bytes).toBeLessThanOrEqual(Math.min(128_000, bytes(render(h.view))));
  }
}

test('A uses the persisted lines and production newline flattening, including the empty frame', () => {
  const h = fixture(['one', 'two', 'three']);
  h.view = [{ start: 0, n: 2, text: 'café\r\n水\rx\ny' }, { start: 2, n: 1, text: 'user: 𝄞' }];
  const expected = '<chat>\n0+2|café 水 x y\n2+1|user: 𝄞\n</chat>';
  expect(render([])).toBe('<chat>\n</chat>');
  expect(render(h.view)).toBe(expected);
  expect(allocate(h, '').A).toEqual({ pieces: h.view, bytes: bytes(expected), prefixBytes: bytes(expected) });
});

test('E fits exactly with kind labels, source IDs and original line breaks, or is entirely absent', () => {
  const h = fixture(['café\r\n水', 'yes']);
  h.messages[0].kind = 'user';
  const size = bytes('<chat>\n0+1|user: café\r\n水\n1+1|talk: yes\n</chat>');
  h.view = [{ start: 0, n: 2, text: 'x'.repeat(size - bytes('<chat>\n0+2|\n</chat>')) }];
  expect(allocate(h, '').E).toEqual({
    pieces: [{ start: 0, n: 1, text: 'café\r\n水' }, { start: 1, n: 1, text: 'yes' }],
    bytes: size, prefixBytes: size,
  });
  h.view[0].text = h.view[0].text.slice(1);
  expect(allocate(h, '').E).toBeNull();
});

test('priority uses the last covered message and child width, not just oldest first', () => {
  const h = fixture(Array(10).fill('source'));
  h.view = [{ ...h.view[0], n: 4 }, { ...h.view[4], n: 4 }, ...h.view.slice(8)];
  h.nodes.set('0:8', 'older pair');
  h.nodes.set('8:2', 'newer\r\npair');
  // Due scores at end 10: 3/4 for the older pair, 1 for the newer pair.
  checkContexts(h, allocate(h, ''), [...h.view.slice(0, 2), { start: 8, n: 2, text: 'newer\r\npair' }]);
});

test('B takes the tail, C prioritizes decisions, unresolved work and results, only D follows the query', () => {
  const h = fixture([
    'Decision: keep blue.', 'Unresolved: port.', 'Result: 7 passed.',
    'status '.repeat(300) + 'Kestrel42\r\nslot 17 ' + 'status '.repeat(300),
    'status '.repeat(80), 'status '.repeat(80), 'status '.repeat(80), 'status '.repeat(80) + 'Mariner',
  ]);
  const before = structuredClone(h);
  const prefix = [{ start: 0, n: 2, text: 'pair 0' }, ...h.view.slice(2)];
  const first = allocate(h, 'STATUS status kestrel42?');
  const second = allocate(h, 'Mariner');
  expect(h).toEqual(before);
  checkContexts(h, first, prefix);
  checkContexts(h, second, prefix);
  expect(first.B!.pieces[prefix.length].start).toBe(7);
  expect(first.B!.pieces[prefix.length].text.endsWith('Mariner')).toBe(true);
  expect(first.C!.pieces.slice(prefix.length, prefix.length + 3).map(p => p.start)).toEqual([0, 1, 2]);
  expect(first.D!.pieces[prefix.length].start).toBe(3);
  expect(first.D!.pieces[prefix.length].text).toContain('Kestrel42\r\nslot 17');
  expect(second.D!.pieces[prefix.length].text).toContain('Mariner');
  for (const key of ['A', 'B', 'C', 'E', 'R'] as const) expect(second[key]).toEqual(first[key]);
  expect(first.R!.pieces.length).toBeGreaterThan(prefix.length);
  expect(first.R).not.toEqual(first.B);
  expect(first.E).toBeNull();
});

test('UTF-8 cuts preserve source spans and never borrow bytes from the label', () => {
  for (let width = 56; width <= 59; width++) {
    const h = fixture(['𝄞'.repeat(900), 'é' + '𝄞'.repeat(500) + '水'], width);
    h.nodes.set('0:2', '合併');
    const result = allocate(h, '水');
    checkContexts(h, result, [{ start: 0, n: 2, text: '合併' }]);
    expect(result.B!.pieces[1].text.endsWith('水')).toBe(true);
    for (const key of variants) expect(result[key]!.bytes).toBeGreaterThan(result.A!.bytes - 4);
  }
});

test('a rare term beats two common terms even after length-changing case folding', () => {
  const h = fixture([
    'İ'.repeat(240) + ' Cobalt17 ' + '水'.repeat(300),
    ...Array(7).fill('build status '.repeat(50)),
  ], 55);
  const result = allocate(h, 'build status cobalt17');
  const prefix = [{ start: 0, n: 2, text: 'pair 0' }, ...h.view.slice(2)];
  checkContexts(h, result, prefix);
  expect(result.D!.pieces[prefix.length].text).toContain('Cobalt17');
});

test('skip unavailable parents without jumping to an ancestor or merging unaligned neighbors', () => {
  const h = fixture(['a', 'b', 'c', 'd']);
  h.nodes.delete('0:2');
  h.nodes.set('1:2', 'not siblings');
  h.nodes.set('0:4', 'unreachable');
  checkContexts(h, allocate(h, ''), [...h.view.slice(0, 2), { start: 2, n: 2, text: 'pair 2' }]);
  h.nodes.delete('2:2');
  const result = allocate(h, '');
  for (const key of variants) expect(result[key]).toEqual(result.A);
});

test('successive stored merges can reach the reserve even when a child merge grows', () => {
  const h = fixture(['a', 'b', 'c', 'd']);
  h.nodes.set('0:2', 'x'.repeat(220));
  h.nodes.set('2:2', 'y'.repeat(190));
  h.nodes.set('0:4', 'root');
  checkContexts(h, allocate(h, ''), [{ start: 0, n: 4, text: 'root' }]);
});

test('the absolute limit applies after framing; stop at the first merge reaching the capped reserve', () => {
  const h = fixture(Array(256).fill('水'.repeat(163)), 500);
  const result = allocate(h, '');
  expect(result.A!.bytes).toBeGreaterThan(128_000);
  expect(result.E).toBeNull();
  const prefix: Piece[] = [];
  let i = 0;
  while (bytes(render([...prefix, ...h.view.slice(i)])) > 128_000 - 16_384) {
    prefix.push({ start: i, n: 2, text: `pair ${i}` });
    i += 2;
  }
  checkContexts(h, result, [...prefix, ...h.view.slice(i)]);
  h.nodes.clear();
  const missing = allocate(h, '');
  for (const key of variants) expect(missing[key]).toBeNull();
});

test('the persisted cutoff bounds even E and scoring; invalid coverage is rejected', () => {
  const h = fixture(['first', 'second']);
  const expected = allocate(h, 'future');
  Object.defineProperty(h.messages, 2, { get() { throw new Error('read past snapshot'); } });
  h.nodes.set('0:4', 'future');
  expect(allocate(h, 'future')).toEqual(expected);
  h.view[1].start = 2;
  expect(() => allocate(h, '')).toThrow('invalid history view');
});
