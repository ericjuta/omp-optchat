// Source availability only. Neither questions nor author keys are inferred from network or private data.
import { readFileSync } from 'node:fs';
import { selectSources } from './resume.ts';
import { check } from './snapshot.ts';
import type { RecordText } from './types.ts';

export function examples(doc: string) {
  const cases = [];
  for (const block of doc.split(/^###? /m)) {
    if (!block.includes('**Evidence:')) continue;
    const raw = /```text\n([^`]+)\n```/.exec(block)?.[1];
    const key = /\*\*Evidence: (\d+(?: \+ \d+)*)\.\*\*/.exec(block)?.[1];
    check(raw && key);
    const lines = raw.split('\n');
    const last = /^q=(\d+) user \| (.+)$/.exec(lines.pop()!);
    check(last && Number(last[1]) === lines.length);
    const records: RecordText[] = [];
    for (const line of lines) {
      const m = /^(\d+) (user|talk|work|tool|echo)(?:→(\d+))? \| (.+)$/.exec(line);
      check(m && Number(m[1]) === records.length);
      const row: RecordText = { kind: m[2] as RecordText['kind'], text: m[4]! };
      check((row.kind === 'echo') === (m[3] !== undefined));
      if (m[3] !== undefined) {
        row.resultFor = Number(m[3]);
        check(records[row.resultFor]?.kind === 'tool');
      }
      records.push(row);
    }
    const required = key.split(' + ').map(Number);
    check(new Set(required).size === required.length && required.every(id => records[id]));
    cases.push({ records, question: last[2]!, required });
  }
  check(cases.length === 6);
  return cases;
}

export async function coverage(file: 'tasks' | 'stress') {
  const cases = examples(readFileSync(new URL(`./${file}.md`, import.meta.url), 'utf8'));
  const rows = [];
  for (const { records, question, required } of cases) {
    const r = await selectSources(records, question);
    check(!r.partial && !r.termless);
    const missing = (arm: 'cold' | 'mix' | 'recent') => required.filter(id => !r[arm].some(p => p.id === id && p.complete));
    rows.push({ cold: missing('cold'), mix: missing('mix'), recent: missing('recent') });
  }
  return rows;
}

if (import.meta.main) {
  for (const panel of ['tasks', 'stress'] as const) console.log(JSON.stringify({ panel, missing: await coverage(panel) }));
}
