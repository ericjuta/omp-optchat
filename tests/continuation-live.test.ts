import {test,expect} from 'bun:test';
import {Meter,compressorFallback,coverage,reconcile,toolReply,type LedgerRow} from '../evals/continuation-live.ts';
import {archive,panel} from '../evals/continuation.ts';
import type {Answer} from '../evals/continuation-grade.ts';
import {parseReview,review} from '../evals/continuation-review.ts';
import type {Judgment} from '../evals/continuation-grade.ts';
test('pending calls count and unknown spend stops dispatch',()=>{
 const m=new Meter();const settle=m.reserve(100,100);expect(()=>settle(null)).toThrow();expect(()=>m.reserve(10,10)).toThrow();
 const n=new Meter();n.reserve(50000000,100);expect(()=>n.reserve(50000000,100)).toThrow();
});
test('reconcile separates settled, unpaired, late and missing receipts',()=>{
 const rows:LedgerRow[]=[
  {id:1,kind:'answer',amount:0.01,spent:0},
  {id:1,kind:'answer',usage:{cost:0.01},spent:0.01,generation:'gen-1'},
  {id:2,kind:'compress',amount:0.02,spent:0.01},
  {id:3,kind:'compress',spent:0.01},
 ];
 const open=reconcile(rows);
 expect(open.reserved).toBe(3);
 expect(open.receipts).toBe(1);
 expect(open.unpaired).toEqual([{id:2,amount:0.02},{id:3,amount:null}]);
 expect(open.unpairedKnown).toBeCloseTo(0.02,10);
 expect(open.unpairedUnknown).toBe(1);
 expect(open.closed).toBe(false);
 const closed=reconcile(rows.concat({kind:'close',missing:[2,3]}));
 expect(closed.missing).toEqual([2,3]);
 expect(closed.late).toEqual([]);
 const late=reconcile(rows.concat({kind:'close',missing:[2,3]},{id:2,kind:'compress',usage:{cost:0.02},spent:0.03,generation:'gen-2'}));
 expect(late.late).toEqual([2]);
 expect(late.missing).toEqual([3]);
 expect(late.spend).toBeCloseTo(0.03,10);
});
test('coverage counts required sources per arm and pairs them',()=>{
 const {story,id}=panel()[0],{full}=archive(id,story.messages);
 const cite=(indices:number[])=>indices.map(i=>full[i].split(' ')[0]).join(' ');
 const rows:Answer[]=[
  {id,arm:'full',answer:cite(story.required)},
  {id,arm:'recent',answer:'no sources here'},
  {id,arm:'optchat',answer:cite(story.required.slice(0,2))},
 ];
 const report=coverage(rows);
 expect(report.triples).toBe(1);
 expect(report.covered).toEqual({full:story.required.length,recent:0,optchat:2});
 expect(report.mean.full).toBe(1);
 expect(report.mean.recent).toBe(0);
 expect(report.vsFull).toEqual([0,0,1]);
 expect(report.vsRecent).toEqual([1,0,0]);
 expect(coverage([{id,arm:'full',answer:'x'}]).triples).toBe(0);
});
test('a failed tool call comes back as the reply instead of ending the run',async()=>{
 const call=(name:string,args:string)=>({function:{name,arguments:args}});
 const lookup=async(name:string,args:unknown)=>{
  if(name!=='zoom') throw Error('unknown tool');
  const {id,n}=args as {id:number;n:number};
  if(id%n!==0) throw Error(`No line ${id}+${n}`);
  return `records ${id}..${id+n-1}`;
 };
 expect(await toolReply(lookup,call('zoom','{"id":2,"n":2}'))).toBe('records 2..3');
 expect(await toolReply(lookup,call('zoom','{"id":3,"n":2}'))).toBe('tool error: No line 3+2');
 expect(await toolReply(lookup,call('zoom','not json'))).toStartWith('tool error:');
 expect(await toolReply(lookup,call('search','{}'))).toBe('tool error: unknown tool');
});
test('a rejected compressor request stops the run and still settles the drain',async()=>{
 const {Drain}=await import('../evals/continuation-live.ts');
 const drain=new Drain(),meter=new Meter();
 const fallback=compressorFallback(drain,async()=>{throw Error('transport down')},meter);
 expect(await fallback({messages:[]})).toBe('');
 expect(meter.stopped).toBe(true);
 await drain.wait();
 expect(drain['active'].size).toBe(0);
 expect(await fallback({notMessages:true})).toBe('');
});
test('an unusable reviewer reply is rejected before it can score',()=>{
 const good={decision:true,state:false,next:false,misleading:false,supported:false,quotes:[{index:1,quote:'x'}]};
 expect(parseReview(JSON.stringify(good))).toEqual(good);
 expect(parseReview('```json\n'+JSON.stringify(good)+'\n```')).toEqual(good);
 expect(()=>parseReview('not json')).toThrow('invalid review');
 expect(()=>parseReview(JSON.stringify({...good,decision:'yes'}))).toThrow('invalid review');
 expect(()=>parseReview(JSON.stringify({...good,quotes:'none'}))).toThrow('invalid review');
 expect(()=>parseReview(JSON.stringify({...good,quotes:[{index:1.5,quote:'x'}]}))).toThrow('invalid review');
 expect(()=>parseReview(JSON.stringify({...good,quotes:[{index:0}]}))).toThrow('invalid review');
});
test('a review resumed from saved votes asks nothing again',async()=>{
 const rows:Answer[]=[
  {id:'a0',arm:'full',answer:'x'},
  {id:'a0',arm:'recent',answer:'y'},
  {id:'a0',arm:'optchat',answer:'z'},
 ];
 const votes:Judgment[]=[];
 const reply=async()=>JSON.stringify({decision:true,state:true,next:true,misleading:false,supported:false,quotes:[]});
 const first=await review(rows,reply,{salt:'s',record:vote=>votes.push(vote)});
 expect(votes.length).toBe(rows.length*2);
 let calls=0;
 const second=await review(rows,async()=>{calls++;return ''},{salt:'s',votes});
 expect(calls).toBe(0);
 expect(second.disagreements).toBe(first.disagreements);
});
test('fresh review on disagreement',async()=>{
 let calls=0;const result=await review([{id:'a0',arm:'full',answer:'unknown'}],async prompt=>{expect(prompt).not.toContain('"arm":');return JSON.stringify({decision:++calls===2,state:false,next:false,misleading:false,supported:false,quotes:[]})});expect(result.disagreements).toBe(1);expect(calls).toBe(3);
});
test('shutdown waits for outstanding usage even after host cancellation',async()=>{
 const {Drain}=await import('../evals/continuation-live.ts');const drain=new Drain();const p=Promise.withResolvers<number>();
 drain.track(p.promise);let closed=false;const wait=drain.wait().then(()=>{closed=true});await Promise.resolve();expect(closed).toBe(false);p.resolve(1);await wait;expect(closed).toBe(true);
});

test('five delayed usage receipts settle after the compressor clients disconnect', async () => {
 const { Drain } = await import('../evals/continuation-live.ts');
 const { startCompressorServer } = await import('./helpers/compressor-server.ts');
 const drain = new Drain(), meter = new Meter();
 const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
 let calls = 0;
 const server = await startCompressorServer([], async () => {
  const settle = meter.reserve(1000, 512);
  const pending = drain.track(release.promise.then(() => {
   settle(0.001);
   return 'summary';
  }));
  if (++calls === 5) started.resolve();
  return pending;
 });
 const abort = new AbortController();
 const clients = Promise.allSettled(Array.from({length:5}, () => fetch(
  `${server.model.baseUrl}/chat/completions`,
  {method:'POST',body:'{}',signal:abort.signal},
 )));
 try {
  await started.promise;
  abort.abort();
  await clients;
  expect(meter.pending).toBeGreaterThan(0);
  const closed = drain.wait();
  release.resolve();
  await closed;
  expect(meter.pending).toBeCloseTo(0, 10);
  expect(meter.spent).toBeCloseTo(0.005, 10);
 } finally {
  abort.abort();
  release.resolve();
  await server.stop();
 }
});

test('the gate arm answers from the whole context, and a different judge changes it', async () => {
 const { Harness, messagesOf } = await import('./helpers/system1-chat.ts');
 const { choice, fakeJudge, noul, score } = await import('./helpers/fake-judge.ts');
 const { assemblyText } = await import('../evals/continuation-live.ts');
 const { id, story } = panel()[0];
 const { full } = archive(id, story.messages);
 const prompt = 'Archive question: ' + story.question;
 /** A judge that says yes to every gate, the way a real one would when the records do state rules. */
 const eager = fakeJudge((request) => Object.fromEntries(Object.keys(request.questions).map((key) => {
  if (/^\d+\+\d+$/.test(key)) return [key, noul(0.9)];
  if (key === 'rule') return [key, noul(0.95)];
  if (key === 'withdraw') return [key, noul(0)];
  if (key === 'supersedes') return [key, choice('none', { none: 1 })];
  if (key === 'label') return [key, choice('decision', { decision: 1, preference: 0, finding: 0, noise: 0 })];
  if (key === 'importance') return [key, score(1)];
  return [key, noul(0.9)];
 })));
 const read = async (judge?: typeof eager) => {
  const h = new Harness();
  try {
   const { host } = await h.open(judge
    ? { judge, flags: { 'optchat-view-bytes': '128000' } }
    : { flags: { 'optchat-view-bytes': '128000' } });
   const prefix = full.map((text) => host.user(text));
   await host.context(prefix);
   const closed = [...prefix, host.assistant('Archive received.')];
   await host.fire('agent_end', { messages: closed, willContinue: false });
   return assemblyText(messagesOf(await host.context([...closed, host.user(prompt)])));
  } finally {
   await h.close();
  }
 };
 const plain = await read();
 const hinted = await read(eager);
 expect(plain).toContain('0+');
 // The view alone is what the primary run answered from; the gate experiment must not lose what follows it.
 expect(assemblyText(messagesOf({ messages: [{ role: 'user', content: 'view only' }] }))).toBe('view only');
 // The gates' own messages reach the answer model, so a paid judge can change what it reads.
 expect(hinted.length).toBeGreaterThan(plain.length);
}, 30_000);

test('a second directory is carried at its receipt cost, not at the meter total it inherited', () => {
 const rows: LedgerRow[] = [
  { id: 1, kind: 'answer', amount: 0.02, spent: 0 },
  { id: 1, kind: 'answer', usage: { cost: 0.01 }, spent: 1.5 },
  { id: 2, kind: 'answer', amount: 0.02, spent: 1.5 },
 ];
 const report = reconcile(rows);
 // `spent` is the whole process's total and already counts other directories.
 expect(report.spend).toBe(1.5);
 expect(report.cost).toBeCloseTo(0.01, 10);
 expect(report.cost + report.unpairedKnown).toBeCloseTo(0.03, 10);
});
