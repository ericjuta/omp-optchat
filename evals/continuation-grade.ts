import { digest, panel, archive } from './continuation.ts';

export interface Review {
 decision:boolean; state:boolean; next:boolean; misleading:boolean;
 // Reviewer verifies attribution and relevance. The scorer also checks literal support.
 supported:boolean; quotes:{index:number;quote:string}[];
}
export function grade(id:string, answer:string, r:Review){
 const story=panel().find(x=>x.id===id)?.story;
 if(!story || !answer.trim() || ![r.decision,r.state,r.next,r.misleading,r.supported].every(v=>typeof v==='boolean')) throw Error('invalid review');
 const {full}=archive(id,story.messages);
 const evidence=r.supported && story.required.every(index=>r.quotes.some(q=>q.index===index)) && r.quotes.every(({index,quote})=>{
  if(!Number.isInteger(index)||index<0||index>=story.messages.length||!quote.trim()) return false;
  const label=full[index].split(' ')[0];
  return story.messages[index].includes(quote) && answer.includes(label) && answer.includes(quote);
 });
 const score=[r.decision,r.state,evidence,r.next].filter(Boolean).length;
 return {score,evidence,misleading:r.misleading,pass:score===4&&!r.misleading};
}
/** Maps an answer's bracketed archive labels to source indices and checks quoted spans. */
export function attribution(id:string,answer:string){
 const item=panel().find(x=>x.id===id);
 if(!item||!answer.trim()) throw Error('invalid answer');
 const {full}=archive(id,item.story.messages);
 const index=new Map(full.map((record,i)=>[record.split(' ')[0].slice(1,-1),i]));
 const labelled=[...answer.matchAll(/\[([^\[\]]*)\]/g)].flatMap(m=>m[1].split(/[,\s]+/))
  .filter(token=>/^[0-9a-f]{10}$/.test(token)).map(token=>index.get(token));
 // A model may cite a record by its position instead of its label; that still shows it found the record.
 const ordinal=[...answer.matchAll(/\[(\d{1,3})(?=[\]:,|\s])/g)].map(m=>Number(m[1]));
 const cited=[...new Set([...labelled,...ordinal])].filter((i):i is number=>i!==undefined&&i>=0&&i<full.length).sort((a,b)=>a-b);
 const sources=item.story.messages.length;
 const quotes=[...answer.matchAll(/["“`]([^"”`\n]{12,})["”`]/g)].map(m=>m[1].trim())
  .map(quote=>({quote,indices:cited.filter(i=>i<sources&&item.story.messages[i].includes(quote))}));
 return {cited,missing:item.story.required.filter(i=>!cited.includes(i)),quotes};
}
export type Arm='full'|'recent'|'optchat';
export type Answer={id:string;arm:Arm;answer:string};
export function blind(rows:Answer[],salt:string){
 const keys=new Set<string>();
 if(!salt) throw Error('missing salt');
 const items=panel();
 return rows.map(row=>{
  const item=items.find(x=>x.id===row.id);
  const code=digest([salt,row.id,row.arm,row.answer]);
  const key=row.id+':'+row.arm;
  if(!item||keys.has(key)||!['full','recent','optchat'].includes(row.arm)||!row.answer.trim()) throw Error('invalid answer');
  keys.add(key);
  const {full}=archive(row.id,item.story.messages);
  return {code,story:item.story,sources:full.slice(0,item.story.messages.length),answer:row.answer};
 }).sort((a,b)=>a.code.localeCompare(b.code));
}
export function paired(rows:(Answer & {pass:boolean;misleading:boolean})[]){
 const arms:Arm[]=['full','recent','optchat'];
 const totals={triples:0,incomplete:0,vsFull:[0,0,0],vsRecent:[0,0,0],passes:[0,0,0],misleading:[0,0,0]};
 for(const id of new Set(rows.map(row=>row.id))){
  const group=rows.filter(row=>row.id===id);
  const ordered=arms.map(a=>group.find(row=>row.arm===a));
  if(group.length!==ordered.filter(Boolean).length) throw Error('invalid arm or duplicate');
  if(group.length!==3){totals.incomplete++;continue;}
  totals.triples++;
  ordered.forEach((row,i)=>{totals.passes[i]+=Number(row!.pass);totals.misleading[i]+=Number(row!.misleading);});
  for(const [i,tally] of [totals.vsFull,totals.vsRecent].entries()){
   const delta=Number(ordered[2]!.pass)-Number(ordered[i]!.pass);
   tally[1-delta]++;// win, tie, loss
  }
 }
 return totals;
}

export type Judgment = {code:string;reviewer:string;review:Review};
/** One adjudicated result per answer: the agreed review, or the third when the first two disagree. */
export function graded(rows:Answer[],salt:string,judgments:Judgment[]){
 const packets=blind(rows,salt);
 const known=new Set(packets.map(p=>p.code));
 if(judgments.some(j=>!known.has(j.code)||!j.reviewer.trim())) throw Error('unknown packet or reviewer');
 return rows.map(row=>{
  const code=digest([salt,row.id,row.arm,row.answer]);
  const votes=judgments.filter(j=>j.code===code);
  if(votes.length<2||votes.length>3||new Set(votes.map(v=>v.reviewer)).size!==votes.length) throw Error('independent reviews required');
  const results=votes.map(({review})=>{
   const result=grade(row.id,row.answer,review);
   return {...result,decision:review.decision,state:review.state,next:review.next};
  });
  const conflict=digest(results[0])!==digest(results[1]);
  if(conflict!==(votes.length===3)) throw Error('need a third review only for disagreements');
  return {...row,...results[conflict?2:0]};
 });
}
/** Human reviewers supply relevance and semantics. A third resolves disagreements. */
export function adjudicate(rows:Answer[],salt:string,judgments:Judgment[]){
 return paired(graded(rows,salt,judgments));
}
