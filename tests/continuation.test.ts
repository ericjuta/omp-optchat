import { expect, test } from 'bun:test';
import { archive, bytes, panel, trials, freeze } from '../evals/continuation.ts';
import { attribution, blind, grade, paired, type Answer } from '../evals/continuation-grade.ts';

test('all triples use identical questions, no answers, and a whole-record suffix',()=>{
 const rows=trials();
 expect(rows.length).toBe(90);
 for(const {id,story} of panel()){
  const group=rows.filter(r=>r.id===id);
  expect(new Set(group.map(r=>r.prompt)).size).toBe(1);
  const records=(arm:string)=>group.find(r=>r.arm===arm)!.records;
  const full=records('full'), recent=records('recent');
  expect(records('optchat')).toEqual(full);
  expect(bytes(full.slice(story.messages.length))).toBeGreaterThan(128000);
  expect(bytes(recent)).toBeLessThanOrEqual(128000);
  expect(bytes(full.slice(-recent.length-1))).toBeGreaterThan(128000);
  expect(full.slice(-recent.length)).toEqual(recent);
  expect(group[0].prompt.endsWith(story.question)).toBe(true);
  for(const i of story.required) expect(recent.includes(full[i])).toBe(false);
 }
});

test('quote, reviewer support and misleading veto are all necessary',()=>{
 const {story,id}=panel()[0];
 const {full}=archive(id,story.messages);
 const quotes=story.required.map(index=>({index,quote:story.messages[index]}));
 const answer=story.required.map(i=>full[i]).join('\n');
 const review={decision:true,state:true,next:true,misleading:false,supported:true,quotes};
 expect(grade(id,answer,review).pass).toBe(true);
 expect(grade(id,answer,{...review,misleading:true}).pass).toBe(false);
 expect(grade(id,answer,{...review,supported:false}).pass).toBe(false);
 expect(grade(id,answer,{...review,quotes:quotes.slice(1)}).pass).toBe(false);
 expect(grade(id,'no source',review).pass).toBe(false);
});

test('attribution maps answer labels to sources and verifies quotes',()=>{
 const {story,id}=panel()[0];
 const {full}=archive(id,story.messages);
 const [a,b]=story.required;
 const answer=`see ${full[a].split(' ')[0]} and [${full[b].split(' ')[0].slice(1,-1)}, 0000000000] "${story.messages[b]}"`;
 const result=attribution(id,answer);
 expect(result.cited).toEqual([a,b].sort((x,y)=>x-y));
 expect(result.missing).toEqual(story.required.filter(i=>i!==a&&i!==b));
 expect(result.quotes).toEqual([{quote:story.messages[b],indices:[b]}]);
 const wrong=attribution(id,`${full[a].split(' ')[0]} "${story.messages[b]}"`);
 expect(wrong.quotes).toEqual([{quote:story.messages[b],indices:[]}]);
 const tail=attribution(id,`${full[full.length-1].split(' ')[0]} "${story.messages[b]}"`);
 expect(tail.cited).toEqual([full.length-1]);
 expect(tail.quotes).toEqual([{quote:story.messages[b],indices:[]}]);
 const ordinal=attribution(id,`[${a}: "${story.messages[a]}"] and [${b}| note]`);
 expect(ordinal.cited).toEqual([a,b].sort((x,y)=>x-y));
 expect(ordinal.quotes).toEqual([{quote:story.messages[a],indices:[a]}]);
 const bare=attribution(id,'no labels or quotes here');
 expect(bare.cited).toEqual([]);
 expect(bare.missing).toEqual(story.required);
 expect(()=>attribution(id,'  ')).toThrow();
});

test('blind packets omit arm labels; incomplete groups never add wins',()=>{
 const rows:Answer[]=trials().slice(0,4).map(({id,arm})=>({id,arm,answer:'unknown'}));
 const packets=blind(rows,'salt');
 expect(packets.every(p=>!('arm' in p))).toBe(true);
 expect(new Set(packets.map(p=>p.code)).size).toBe(4);
 expect(()=>blind(rows.concat(rows),'salt')).toThrow();
 const counts=paired(rows.map(r=>({...r,pass:r.arm!=='recent',misleading:false})));
 expect(counts.triples).toBe(1);
 expect(counts.incomplete).toBe(1);
 expect(counts.vsRecent).toEqual([1,0,0]);
 expect(counts.vsFull).toEqual([0,1,0]);
});

import { frozen } from '../evals/continuation-run.ts';
test('source archive, question, arm order and grading keys are pinned',()=>{
 expect(freeze()).toBe(frozen);
});

import { adjudicate } from '../evals/continuation-grade.ts';
test('two reviews must agree on dimensions, not just point totals',()=>{
 const row:Answer={id:'b0',arm:'full',answer:'unknown'};
 const [{code}]=blind([row],'salt');
 const review={decision:true,state:false,next:false,supported:false,misleading:false,quotes:[]};
 const first={code,reviewer:'one',review};
 const second={code,reviewer:'two',review:{...review,decision:false,state:true}};
 expect(()=>adjudicate([row],'salt',[first,first])).toThrow();
 expect(()=>adjudicate([row],'salt',[first,second])).toThrow();
 expect(()=>adjudicate([row],'other',[first,second])).toThrow();
 expect(adjudicate([row],'salt',[first,second,{...first,reviewer:'three'}]).incomplete).toBe(1);
});
