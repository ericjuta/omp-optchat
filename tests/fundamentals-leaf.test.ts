import { expect, test } from 'bun:test';
import { leafAudit } from '../evals/fundamentals/leaf.ts';
import type { History } from '../evals/fundamentals/types.ts';

const padding = 'x'.repeat(512);
function history(...pairs: [string, string][]): History {
  return {
    messages: pairs.map(([text]) => ({ kind: 'echo', text: `${padding}\n${text}` })),
    nodes: new Map(pairs.map(([, summary], i) => [`${i}:1`, summary])),
    view: [],
  };
}

test('only long labeled echoes with a built leaf enter the paired counts', () => {
  const exact = '🌐'.repeat(125) + '\n1.2.3'; // 512 bytes with the label
  const long = `!${exact}`;
  const h: History = {
    messages: [
      { kind: 'echo', text: exact }, { kind: 'tool', text: long },
      { kind: 'echo', text: long }, { kind: 'echo', text: long },
    ],
    nodes: new Map([['0:1', '1.2.3'], ['1:1', '1.2.3'], ['2:1', 'echo: notes'], ['2:2', '1.2.3']]),
    view: [{ start: 0, n: 4, text: '1.2.3' }],
  };
  expect(leafAudit(h)).toEqual({
    longEchoes: 2, missingLeaves: 1, changed: 1,
    identifiers: 1, baseline: 0, variant: 1, lost: 0, gained: 1,
    baselineBytes: 11, variantBytes: 11, displacedBytes: 5,
  });
});

test('counts distinct source IDs per message, including simultaneous losses and gains', () => {
  const h = history(
    ['alpha.ts\nalpha.ts\nbeta.ts\nbeta.ts', 'echo: alpha.ts spare.py'],
    ['alpha.ts\nbeta.ts\nalpha.ts', 'echo: beta.ts beta.ts'],
  );
  const snapshot = structuredClone(h);
  const result = leafAudit(h);
  // First leaf keeps alpha.ts, second loses beta.ts. spare.py is not a source ID.
  expect(result).toMatchObject({
    identifiers: 4, baseline: 2, variant: 3, gained: 2, lost: 1, changed: 2,
    displacedBytes: Buffer.byteLength(' spare.py') + Buffer.byteLength('beta.ts beta.ts'),
  });
  expect(result.variant - result.baseline).toBe(result.gained - result.lost);
  expect(Object.values(result).every(Number.isSafeInteger)).toBeTrue();
  expect(JSON.stringify(result)).not.toMatch(/alpha|beta|spare/);
  expect(leafAudit(h)).toEqual(result);
  expect(h).toEqual(snapshot);
});

test('whole untrimmed UTF-8 lines must fit each leaf, even when the identifier alone fits', () => {
  const line = '  🧪 zulu.ts  ';
  const size = Buffer.byteLength(line);
  const small = 'echo: ' + 'a'.repeat(size - 1);
  expect(leafAudit(history([line, small]))).toMatchObject({
    identifiers: 1, changed: 0, gained: 0, displacedBytes: 0, variantBytes: 6 + size - 1,
  });
  const exact = 'echo: ' + 'é'.repeat(size / 2);
  expect(leafAudit(history([`private.yaml ${padding}\r\n${line}\r\n`, exact]))).toMatchObject({
    identifiers: 2, changed: 1, gained: 1, displacedBytes: size,
    baselineBytes: 6 + size, variantBytes: 6 + size,
  });
});

test('charges separators, skips duplicates and counts all identifiers on a selected line', () => {
  const source = 'plain\nfoo.ts\nfoo.ts\r--build v1.2.3\nbar.py';
  const size = Buffer.byteLength('foo.ts\n--build v1.2.3');
  const audit = (n: number) => leafAudit(history([source, 'x'.repeat(n)]));
  expect(audit(size)).toMatchObject({ identifiers: 4, gained: 3, variantBytes: size });
  // One byte short: skip the two-ID line and continue to bar.py.
  expect(audit(size - 1)).toMatchObject({ gained: 2, variantBytes: Buffer.byteLength('foo.ts\nbar.py') });
});

test('neither substrings nor a clipped summary token count as recovered identifiers', () => {
  const h = history([`1.2.3 ${padding}\nnew.ts`, '1.2.30 other']);
  // After reserving new.ts and a separator, only five bytes would remain for 1.2.30.
  expect(leafAudit(h)).toMatchObject({
    identifiers: 2, baseline: 0, variant: 1, gained: 1, lost: 0, displacedBytes: 12, variantBytes: 6,
  });
});

test('no new source identifier leaves the summary intact', () => {
  expect(leafAudit(history(['keep.md\nkeep.md', 'echo: keep.md and prose'], ['nothing', 'echo: other.md'])))
    .toMatchObject({ identifiers: 1, baseline: 1, variant: 1, gained: 0, lost: 0, changed: 0, displacedBytes: 0 });
  expect(Object.values(leafAudit(history())).every(n => n === 0)).toBeTrue();
});
