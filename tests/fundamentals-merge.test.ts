import { expect, test } from 'bun:test';
import { createOptChat } from '../src/index.ts';
import { isRecord } from '../src/type-guards.ts';
import { startCompressorServer } from './helpers/compressor-server.ts';
import { openFakeHost, type FakeHost } from './helpers/fake-host.ts';
import { messagesOf, routedJudge, SMALL_NODES, talk, until, viewContent } from './helpers/system1-chat.ts';

const SOURCE = `Use Postgres for the ledger because writes must be durable. ${'Engineering notes. '.repeat(30)}End.`;
const DECISION = 'This record is a decision; keep the choice and its reason. Its importance is high.';
const FINDING = 'This record is a finding; keep the fact and its source. Its importance is high.';
// Each user leaf fits 64 bytes, but neither fits alongside the verbatim "talk: noted".
const SPECIFIC = 'Keep Postgres for durable writes to the ledger table.';
const GENERIC = 'Discussed database storage options for the ledger.';

function instruction(body: Record<string, unknown>): string {
  const user = messagesOf(body).find(m => isRecord(m) && m.role === 'user');
  if (!isRecord(user)) return '';
  const text = Array.isArray(user.content)
    ? user.content.map(part => isRecord(part) ? part.text : '').join('')
    : String(user.content);
  const start = text.lastIndexOf('Compaction: ');
  return start < 0 ? '' : text.slice(start);
}

// No arm or call history: only the leaf reads a hint. The parent reads only its two children,
// not the surrounding <chat> (which can also contain the leaf).
function compress(body: Record<string, unknown>): string {
  const [task, input] = instruction(body).split('<input>\n');
  if (task.startsWith('Compaction: compress message')) return task.includes(DECISION) ? SPECIFIC : GENERIC;
  if (task.startsWith('Compaction: merge lines')) {
    return input === `user: ${SPECIFIC}\ntalk: noted\n</input>` ? 'Ledger uses Postgres.' : 'Ledger storage discussed.';
  }
  return 'Unexpected compaction task.';
}

async function waitForPair(host: FakeHost) {
  // A fresh turn waits for leaves, not optional parents. Wait before it freezes the view.
  await until(async () => (await host.command('status')).some(n =>
    n.message.includes('messages: 2; tree nodes: 3; compressor jobs running: 0')), 'the merged pair');
}

async function rebuild(value: 'on' | 'off', label: 'decision' | 'finding' = 'decision') {
  const judge = routedJudge({ value: { label, importance: 1.8 } });
  const compressor = await startCompressorServer([], compress);
  let host: FakeHost | undefined;
  try {
    host = await openFakeHost(createOptChat({ judge: () => judge }), {
      flags: { ...SMALL_NODES, 'no-optchat-extract': true, 'no-optchat-value-score': value === 'off' },
      model: compressor.model,
      mainModel: compressor.model,
      apiKey: 'fixture-key',
    });
    const transcript = await talk(host, [], SOURCE);
    await waitForPair(host);
    const children = await host.callTool('zoom', { id: 0, n: 2 });
    const originals = [await host.callTool('zoom', { id: 0, n: 1 }), await host.callTool('zoom', { id: 1, n: 1 })];
    const view = viewContent(messagesOf(await host.context([...transcript, host.user('next')])));

    expect(compressor.bodies).toHaveLength(2);
    const [leaf, merge] = compressor.bodies.map(instruction);
    expect(leaf).toStartWith('Compaction: compress message 0 ');
    expect(leaf).toEndWith(`<input>\nuser: ${SOURCE}\n</input>`);
    expect(merge).toStartWith('Compaction: merge lines 0+1 and 1+1,');
    const unhinted = value === 'off' ? compressor.bodies : compressor.bodies.slice(1);
    expect(JSON.stringify(unhinted)).not.toMatch(/This record is |Its importance is /);
    // Other gates still have a working judge, even in the opt-out arm.
    expect(judge.requests.some(r => 'rule' in r.questions)).toBe(true);
    const values = judge.requests.filter(r => 'label' in r.questions || 'importance' in r.questions);
    return { originals, children, view, leaf, merge, judged: values.map(r => r.state) };
  } finally {
    try { await host?.close(); } finally { await compressor.stop(); }
  }
}

function expectPair(arm: { children: string; merge: string; view: string }, summary: string, parent: string) {
  expect(arm.children).toContain(`0+1|user: ${summary}\n1+1|talk: noted`);
  expect(arm.merge).toEndWith(`<input>\nuser: ${summary}\ntalk: noted\n</input>`);
  expect(arm.view).toContain(`0+2|${parent}`);
  expect(arm.view).not.toContain(summary);
}

test('value changes a rebuilt leaf and reaches its rendered parent only through the children', async () => {
  const on = await rebuild('on');
  const off = await rebuild('off');
  expect(on.originals).toEqual(off.originals);
  expect(on.judged).toEqual([SOURCE]);
  expect(off.judged).toEqual([]);
  expect(on.leaf).toContain(`${DECISION}\n<input>`);
  expect(on.leaf.replace(`${DECISION}\n`, '')).toBe(off.leaf);
  expect(on.merge.replace(SPECIFIC, GENERIC)).toBe(off.merge);
  expectPair(on, SPECIFIC, 'Ledger uses Postgres.');
  expectPair(off, GENERIC, 'Ledger storage discussed.');
}, 15_000); // Two independent hosts, each with its own five-second parent deadline.

test('high importance alone does not trigger the scripted decision path', async () => {
  const finding = await rebuild('on', 'finding');
  expect(finding.judged).toEqual([SOURCE]);
  expect(finding.leaf).toContain(`${FINDING}\n<input>`);
  expectPair(finding, GENERIC, 'Ledger storage discussed.');
}, 10_000);
