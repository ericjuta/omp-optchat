import { expect, test } from 'bun:test';
import { Harness, messagesOf, talk, viewContent } from './helpers/system1-chat.ts';

// Deliberately responsive stub. This proves plumbing, not the value of real hints.
async function rebuild(off: boolean) {
  const harness = new Harness();
  try {
    const { host, judge, compressor } = await harness.open({
      flags: off ? { 'no-optchat-value-score': true } : {},
      routes: { value: { label: 'decision', importance: 1.8 } },
      compressorFallback: body => JSON.stringify(body).includes('Its importance is high.')
        ? 'Use ledger db for durability.' : 'Database discussion.',
    });
    const source = `Keep ledgerpilot.rs for durability. ${'Engineering notes. '.repeat(40)}`;
    const transcript = await talk(host, [], source);
    const view = viewContent(messagesOf(await host.context([...transcript, host.user('next')])));
    expect(view).not.toContain('ledgerpilot');
    const hits = await host.callTool('chat_search', { text: 'ledgerpilot' });
    const ids = [...hits.matchAll(/^(\d+)\|/gm)].map(m => Number(m[1]));
    expect(ids).toHaveLength(1);
    expect(await host.callTool('zoom', { id: ids[0], n: 1 })).toContain(source);
    expect(await host.callTool('chat_search', { text: 'otherpilot' })).not.toMatch(/^\d+\|/m);
    return { view, calls: compressor.bodies.length, labels: judge.requests.filter(r => 'label' in r.questions).length };
  } finally {
    await harness.close();
  }
}

test('independent value rebuilds change scripted summaries but preserve source lookup', async () => {
  const on = await rebuild(false);
  const off = await rebuild(true);
  expect(on.labels).toBeGreaterThan(0);
  expect(off.labels).toBe(0);
  expect(on.calls).toBe(off.calls);
  expect(on.view).toContain('Use ledger db');
  expect(off.view).toContain('Database discussion');
}, 15_000); // Allow both isolated hosts to start, settle and drain under load.
