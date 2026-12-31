import {AuthStorage} from '@oh-my-pi/pi-ai';
import type {Judge} from '@oh-my-pi/pi-ai';
import {appendFileSync,mkdirSync} from 'node:fs';
import {Harness,messagesOf,viewContent} from '../tests/helpers/system1-chat.ts';
import {startCompressorServer} from '../tests/helpers/compressor-server.ts';
import {digest,freeze,panel,trials} from './continuation.ts';
import {frozen} from './continuation-run.ts';
import {attribution,graded,type Answer,type Arm,type Judgment} from './continuation-grade.ts';
import {paidJudge} from './continuation-judge.ts';
const model='openai/gpt-4.1-mini';
/** The primary three-arm run. */
const scriptedDir='.verify/continuation-live-v3';
/** The production-gate experiment: the same stories under a scripted control and a paid judge. */
const gateDirs={scripted:'.verify/continuation-gate-v1/scripted',paid:'.verify/continuation-gate-v1/paid'};
/** The pairs the $5 ceiling buys, fixed in panel order before the run. */
const gateStories=20;
const log=(dir:string,file:string,data:unknown)=>appendFileSync(`${dir}/${file}.jsonl`,JSON.stringify(data)+'\n',{mode:0o600});
export class Meter {
 spent=0; pending=0; stopped=false;
 /** Amount reserved by the most recent call, so the caller can journal it before dispatch. */
 last=0;
 constructor(readonly cap=30){}
 reserve(bytes:number,max:number){
  const amount=((bytes+4096)*0.4+max*1.6)/1e6;
  if(this.stopped||!Number.isSafeInteger(bytes)||bytes<1||!Number.isSafeInteger(max)||max<1||this.spent+this.pending+amount>this.cap){this.stopped=true;throw Error('budget stop')}
  this.last=amount;this.pending+=amount;
  let done=false;
  return (cost:unknown)=>{
   if(done||typeof cost!=='number'||!Number.isFinite(cost)||cost<=0||cost>amount){this.stopped=true;throw Error('unknown or excess cost')}
   done=true;this.pending-=amount;this.spent+=cost;
  }
 }
}
export class Drain {
 private active=new Set<Promise<unknown>>();
 track<T>(request:Promise<T>){
  this.active.add(request);
  const remove=()=>this.active.delete(request);
  request.then(remove,remove);
  return request;
 }
 async wait(){while(this.active.size)await Promise.allSettled([...this.active])}
}
export type LedgerRow={id?:number;kind:string;amount?:number;spent?:number;usage?:Record<string,unknown>;at?:number;generation?:string|null;requestId?:string|null;missing?:number[]};
/**
 * Separates reservations that got a receipt from those that did not. Receipts that arrive after a `close`
 * row are late; ids the close listed that still have no receipt are missing.
 */
export function reconcile(rows:LedgerRow[]){
 const open=new Map<number,number|null>(),receipts=new Map<number,string|null>();
 let spend=0,cost=0,close:number[]|undefined;
 for(const row of rows){
  if(row.kind==='close'&&Array.isArray(row.missing)){close=row.missing;continue}
  if(typeof row.id!=='number')continue;
  if(row.usage){
   receipts.set(row.id,row.generation??null);
   if(typeof row.spent==='number')spend=row.spent;
   // `spent` is the meter's total for the whole process, so a second directory cannot be added to it.
   const charged=row.usage.cost;
   if(typeof charged==='number'&&Number.isFinite(charged))cost+=charged;
  }else open.set(row.id,typeof row.amount==='number'?row.amount:null);
 }
 const unpaired=[...open].filter(([id])=>!receipts.has(id)).map(([id,amount])=>({id,amount}));
 return {
  reserved:open.size,receipts:receipts.size,spend,cost,unpaired,
  unpairedKnown:unpaired.reduce((sum,row)=>sum+(row.amount??0),0),
  unpairedUnknown:unpaired.filter(row=>row.amount===null).length,
  late:(close??[]).filter(id=>receipts.has(id)),
  missing:(close??[]).filter(id=>!receipts.has(id)),
  closed:close!==undefined,
  closedWith:close,
 };
}
/**
 * Returns a tool's reply, or the tool's error as the reply. Production OMP hands a failed tool call back to
 * the model so it can correct the arguments; an unaligned `zoom` must not end the run.
 */
export async function toolReply(lookup:(name:string,args:unknown)=>Promise<string>,call:{function:{name:string;arguments:string}}){
 try{return await lookup(call.function.name,JSON.parse(call.function.arguments) as unknown)}
 catch(e){return 'tool error: '+(e instanceof Error?e.message:'failed')}
}
/** Required-source citation coverage per arm, with the paired rule used for passes. Deterministic and free. */
export function coverage(rows:Answer[]){
 const items=panel(),arms:Arm[]=['full','recent','optchat'];
 const total={triples:0,required:0,covered:{full:0,recent:0,optchat:0},vsFull:[0,0,0],vsRecent:[0,0,0]};
 for(const id of new Set(rows.map(row=>row.id))){
  const item=items.find(x=>x.id===id),group=rows.filter(row=>row.id===id);
  if(!item||group.length!==3)continue;
  const cited=arms.map(arm=>{
   const row=group.find(x=>x.arm===arm);
   if(!row)throw Error('invalid arm or duplicate');
   return item.story.required.length-attribution(id,row.answer).missing.length;
  });
  total.triples++;total.required+=item.story.required.length;
  arms.forEach((arm,i)=>{total.covered[arm]+=cited[i]});
  for(const [i,tally] of [total.vsFull,total.vsRecent].entries()) tally[1-Math.sign(cited[2]-cited[i])]++;
 }
 const mean=Object.fromEntries(arms.map(arm=>[arm,total.required?total.covered[arm]/total.required:0]));
 return {...total,mean};
}
/**
 * The context the host would send for the answer turn: the view, then the System One messages after it.
 * Production sends all of it; the primary run answered from the view alone, so the gate experiment answers
 * from this assembly in both of its arms.
 */
export function assemblyText(messages:unknown[]){
 return messages.map(message=>{
  const content=JSON.parse(viewContent([message])) as unknown;
  if(typeof content==='string')return content;
  if(!Array.isArray(content))return '';
  return content.map(part=>{
   if(typeof part!=='object'||part===null||!('text' in part))return '';
   const {text}=part;
   return typeof text==='string'?text:'';
  }).join('');
 }).filter(text=>text.trim()).join('\n\n');
}
type Graded=Answer&{pass:boolean;misleading:boolean};
/** Paired per-story comparison of two graded arms: passes, misleading claims and required-source coverage. */
export function gateCompare(a:Graded[],b:Graded[]){
 const only=(rows:Graded[])=>rows.filter(row=>row.arm==='optchat');
 const left=only(a),right=only(b);
 const ids=[...new Set(left.map(row=>row.id))].filter(id=>right.some(row=>row.id===id)).sort();
 const totals={stories:0,required:0,covered:[0,0],passes:[0,0],misleading:[0,0],coverageWin:[0,0,0],passWin:[0,0,0]};
 /** Win/tie/loss tallies are indexed by outcome; the per-arm figures accumulate a value. */
 const bump=(tally:number[],index:number)=>tally[index]=(tally[index]??0)+1;
 const add=(figures:number[],index:number,value:number)=>figures[index]=(figures[index]??0)+value;
 for(const id of ids){
  const first=left.find(row=>row.id===id),second=right.find(row=>row.id===id);
  if(!first||!second)continue;
  const need=panel().find(item=>item.id===id)?.story.required.length??0;
  const cited=[need-attribution(id,first.answer).missing.length,need-attribution(id,second.answer).missing.length];
  totals.stories++;totals.required+=need;
  for(const i of [0,1]){
   const flags=[first,second][i];
   add(totals.covered,i,cited[i]??0);
   add(totals.passes,i,Number(flags?.pass));
   add(totals.misleading,i,Number(flags?.misleading));
  }
  bump(totals.coverageWin,1-Math.sign((cited[1] as number)-(cited[0] as number)));
  bump(totals.passWin,1-Math.sign(Number(second.pass)-Number(first.pass)));
 }
 const mean=totals.required?totals.covered.map(count=>count/totals.required):[0,0];
 return {...totals,mean};
}
/** Answers one compressor request and fails closed: a rejected request stops the run and yields no summary. */
export function compressorFallback(drain:Drain,send:(messages:unknown[],kind:string,max:number)=>Promise<{content?:string}>,meter:Meter){
 return async (body:Record<string,unknown>)=>{
  try{
   if(!Array.isArray(body.messages)) throw Error('invalid compressor request');
   return (await drain.track(send(body.messages,'compress',512))).content??'';
  }catch{meter.stopped=true;return ''}
 };
}
const tools=['zoom','chat_search'].map(name=>({type:'function',function:{name,description:name==='zoom'?'Read n original records from zero-based id':'Find records by keyword',parameters:{type:'object',properties:name==='zoom'?{id:{type:'integer'},n:{type:'integer'}}:{text:{type:'string'},kind:{type:'string',enum:['user']}},required:name==='zoom'?['id','n']:['text','kind']}}}));
/** The pilot answered the first triple; a resume continues after it instead of repeating it. */
const answered=3;
const readAnswers=async(dir:string)=>{
 const text=await Bun.file(`${dir}/answers.jsonl`).text().catch(()=>'');
 return text.trim()?text.trim().split('\n').map(line=>JSON.parse(line) as Answer):[];
};
const readVotes=async(dir:string)=>{
 const text=await Bun.file(`${dir}/reviews.jsonl`).text().catch(()=>'');
 return text.trim()?text.trim().split('\n').map(line=>JSON.parse(line) as Judgment):[];
};
/** A run's answers, adjudicated from its saved votes. Rows whose reviews never finished are left out. */
export async function gradedRun(dir:string){
 const rows=await readAnswers(dir),salt=await Bun.file(`${dir}/salt`).text(),votes=await readVotes(dir);
 const codes=new Map<string,number>();
 for(const vote of votes)codes.set(vote.code,(codes.get(vote.code)??0)+1);
 const complete=rows.filter(row=>(codes.get(digest([salt,row.id,row.arm,row.answer]))??0)>=2);
 const keep=new Set(complete.map(row=>digest([salt,row.id,row.arm,row.answer])));
 return {rows:graded(complete,salt,votes.filter(vote=>keep.has(vote.code))),graded:complete.length,answers:rows.length};
}
/** The gate experiment's stories: the first `gateStories` the primary run answered, in panel order. */
export async function gateStoryIds(){
 const ids=[...new Set((await readAnswers(scriptedDir)).filter(row=>row.arm==='optchat').map(row=>row.id))];
 return new Set(ids.slice(0,gateStories));
}
interface RunOptions{
 live:boolean;
 /** The primary run's answers, ledger, salt and reviews live here. Ignored by the gate run. */
 dir:string;
 /** Hard ceiling for everything this run dispatches. */
 cap:number;
  /** The production-gate experiment: both arms, the production assembly, one shared ceiling. */
  gate?:boolean;
  /** The gate run's reviews and comparison only, for a pass that stopped before its review phase. */
  reviewOnly?:boolean;
}
async function run(options:RunOptions){
 const {cap,gate=false}=options;
 const meter=new Meter(cap);
 if(freeze()!==frozen) throw Error('panel changed');
 let key='';
 if(options.live){
  const db=await AuthStorage.create(process.env.HOME+'/.omp/agent/agent.db');
  try{await db.reload();key=await db.getApiKey('openrouter')??''}finally{db.close()}
  if(!key)throw Error('no route');
 }
 // The gate experiment dispatches into two directories, so `dir` follows the pass in progress.
 let dir=options.dir,trial='',seq=0;
 /**
  * The trial in progress owns the requests it starts, so its shutdown waits for them. A judgment the host
  * abandons on its own timeout is one of those: it must settle before the trial is accounted for.
  */
 let track:<T>(request:Promise<T>)=>Promise<T>=(request)=>request;
 async function send(messages:unknown[],kind:string,max:number,allow=false):Promise<{content?:string;tool_calls?:{id:string;function:{name:string;arguments:string}}[];usage?:{prompt_tokens?:number;completion_tokens?:number;cost?:number};latencyMs?:number}>{
  if(!options.live)return {content:kind==='compress'?'Archive entry.':'fixture'};
  const body=JSON.stringify({model,messages,temperature:0,max_tokens:max,provider:{max_price:{prompt:0.4,completion:1.6}},...(allow?{tools}:{}),...(kind==='review'?{response_format:{type:'json_object'}}:{})});
  const settle=meter.reserve(Buffer.byteLength(body),max),id=++seq,started=Date.now();
  try{
   log(dir,'ledger',{id,trial,kind,amount:meter.last,reserved:meter.pending,spent:meter.spent,at:Date.now()});
   const res=await fetch('https://openrouter.ai/api/v1/chat/completions',{method:'POST',redirect:'error',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body,signal:AbortSignal.timeout(60000)});
   if(!res.ok)throw Error(`HTTP ${res.status}`);
   const data=await res.json() as any;
   settle(data.usage?.cost);
   log(dir,'ledger',{id,trial,kind,usage:data.usage,model:data.model,spent:meter.spent,at:Date.now(),generation:typeof data.id==='string'?data.id:null,requestId:res.headers.get('x-request-id')});
   if(data.model!==model||!['stop','tool_calls'].includes(data.choices?.[0]?.finish_reason)) throw Error('invalid completion');
   return {...data.choices[0].message,usage:data.usage??{},latencyMs:Date.now()-started};
  }catch(e){
   meter.stopped=true;
   const cause=e instanceof Error?e.message:'failed';
   // A bare status is already precise; anything else keeps its cause, so a stopped run can be diagnosed.
   throw Error(/^HTTP \d+$/.test(cause)?cause:`dispatch or accounting failure: ${cause}`);
  }
 }
 /** The paid judge journals every judgment, and an unusable reply stops the arm instead of being retried. */
 const paid=paidJudge(async(prompt,max)=>{
  const reply=await track(send([{role:'user',content:prompt}],'judge',max));
  const usage=reply.usage??{},cost=usage.cost;
  if(typeof cost!=='number'||!Number.isFinite(cost)) throw Error('unknown judge cost');
  const input=usage.prompt_tokens??0,output=usage.completion_tokens??0,latencyMs=reply.latencyMs??0;
  log(dir,'judge',{trial,at:Date.now(),latencyMs,input,output,cost,bytes:Buffer.byteLength(prompt)});
  return {content:reply.content??'',latencyMs,cost,input,output};
 });
 /** One pass over its trials, then that pass's reviews. Returns the answers it produced or resumed. */
 async function pass(passDir:string,stories:Set<string>|undefined,judge:Judge|undefined,resume:boolean){
  dir=passDir;
  // A fixture run proves the loop and must leave the recorded run's answers, salt and reviews untouched.
  if(options.live)mkdirSync(passDir,{recursive:true,mode:0o700});
  const rows=resume?await readAnswers(passDir):[];
  const answeredTrials=new Set(rows.map(row=>row.id+'-'+row.arm));
  for(const [index,t] of trials().entries()){
   if(stories&&(!stories.has(t.id)||t.arm!=='optchat'))continue;
  // A resumed pass never repeats a trial it already answered, whichever arm it is.
  if(answeredTrials.has(t.id+'-'+t.arm))continue;
  if(!stories&&resume&&index<answered)continue;
   if(!stories&&!resume&&index>=3)break;
   if(meter.spent>cap*0.9)break;
   trial=t.id+'-'+t.arm;
   const drain=new Drain(),h=new Harness(),ack='Archive received.';
   track=drain.track.bind(drain);
   try{
    let archive=t.records.join('\n');let lookup:((name:string,args:unknown)=>Promise<string>)|undefined;
    if(t.arm==='optchat'){
     const compressor=await startCompressorServer([],compressorFallback(drain,send,meter));h.servers.push(compressor);
     const {host}=await h.open({compressor,flags:{'optchat-view-bytes':'128000'},...(judge?{judge}:{})});
     const prefix=t.records.map(text=>host.user(text));await host.context(prefix);
     const closed=[...prefix,host.assistant(ack)];await host.fire('agent_end',{messages:closed,willContinue:false});
     const context=messagesOf(await host.context([...closed,host.user(t.prompt)]));
     archive=stories?assemblyText(context):JSON.parse(viewContent(context)).map((p:any)=>p.text).join('');
     if(!compressor.bodies.length||!archive.includes('0+')||meter.stopped)throw Error('compression failed');
     lookup=async(name,args)=>{
      if(!['zoom','chat_search'].includes(name))throw Error('unknown tool');
      if(typeof args!=='object'||args===null)throw Error('invalid arguments');
      // The guard above establishes the shape the host expects.
      return host.callTool(name,args as Record<string,unknown>);
     };
    }
    const messages:any[]=[{role:'user',content:archive},{role:'assistant',content:ack},{role:'user',content:t.prompt}];
    for(let turn=0;turn<=4;turn++){
     const m=await send(messages,'answer',1400,!!lookup&&turn<4);
     if(!m.tool_calls?.length){if(!m.content?.trim())throw Error('empty');const row={id:t.id,arm:t.arm,answer:m.content};rows.push(row);if(options.live)log(passDir,'answers',row);break}
     if(!lookup||turn===4)throw Error('unexpected tool');messages.push(m);
     for(const c of m.tool_calls){const text=await toolReply(lookup,c);messages.push({role:'tool',tool_call_id:c.id,content:text.slice(0,16384)});if(options.live)log(passDir,'tools',{trial,name:c.function.name,bytes:text.length,error:text.startsWith('tool error:')})}
    }
   }finally{
   // The host can still ask for a judgment while it closes, so tracking ends only once the drain is settled.
   try{await h.close()}finally{await drain.wait()}
   track=request=>request;
  }
   console.log(trial,meter.spent);if(meter.stopped||meter.pending>1e-7)throw Error('stop');
  }
  if(!options.live)return {rows:[],graded:0};
  return reviewPass(passDir,rows);
 }
 /** Reviews a pass's saved answers, reusing the votes already paid for. */
 async function reviewPass(passDir:string,rows:Answer[]){
  dir=passDir;
  const {review}=await import('./continuation-review.ts');
  const saltFile=`${passDir}/salt`;
  const salt=(await Bun.file(saltFile).text().catch(()=>''))||crypto.randomUUID();
  await Bun.write(saltFile,salt);
  trial='blind';
  // A failed review call must not discard the packets already paid for.
  const result=await review(rows,async prompt=>(await send([{role:'user',content:prompt}],'review',2048)).content??'',{salt,votes:await readVotes(passDir),record:vote=>log(passDir,'reviews',vote)});
  log(passDir,'report',result);
  return result;
 }
 if(gate){
  for(const passDir of [gateDirs.scripted,gateDirs.paid]){
   const text=await Bun.file(`${passDir}/ledger.jsonl`).text().catch(()=>'');
   const earlier=reconcile(text.trim()?text.trim().split('\n').map(line=>JSON.parse(line) as LedgerRow):[]);
   meter.spent+=earlier.cost+earlier.unpairedKnown;
  }
  const stories=await gateStoryIds();
  if(!stories.size)throw Error('the gate run pairs against the primary run');
  if(options.reviewOnly){
   // Finish the reviews already-paid answers are waiting on, without dispatching another story.
   for(const passDir of [gateDirs.scripted,gateDirs.paid])await reviewPass(passDir,await readAnswers(passDir));
  }else{
   if(meter.spent>cap*0.9)throw Error('ceiling reached');
   await pass(gateDirs.scripted,stories,undefined,true);
   await pass(gateDirs.paid,stories,paid,true);
  }
  const compared=gateCompare((await gradedRun(gateDirs.scripted)).rows,(await gradedRun(gateDirs.paid)).rows);
  log(gateDirs.paid,'compare',compared);
  console.log(JSON.stringify({compare:compared,judge:{calls:paid.calls,latencyMs:paid.latencyMs,cost:paid.cost},spent:meter.spent},null,1));
  return;
 }
 if(options.live){
  const text=await Bun.file(`${dir}/ledger.jsonl`).text().catch(()=>'');
  const earlier=reconcile(text.trim()?text.trim().split('\n').map(line=>JSON.parse(line) as LedgerRow):[]);
  meter.spent=earlier.cost+earlier.unpairedKnown;
  if(meter.spent>cap*0.9)throw Error('ceiling reached');
 }
 await pass(dir,undefined,undefined,options.live);
}
async function coverageRun(dir:string){
 console.log(JSON.stringify(coverage(await readAnswers(dir)),null,1));
}
/** Reads the run's ledger, prints the reconciliation, and records which ids were unpaired at this close. */
async function reconcileRun(dir:string){
 const text=await Bun.file(`${dir}/ledger.jsonl`).text().catch(()=>'');
 const rows=text.trim()?text.trim().split('\n').map(line=>JSON.parse(line) as LedgerRow):[];
 const report=reconcile(rows),unpaired=report.unpaired.map(row=>row.id);
 if(unpaired.length&&unpaired.join()!==(report.closedWith??[]).join()) log(dir,'ledger',{kind:'close',at:Date.now(),missing:unpaired});
 console.log(JSON.stringify(report,null,1));
}
if(import.meta.main){
 const argv=process.argv.slice(2),mode=argv.join(' ');
 if(mode==='--reconcile') await reconcileRun(scriptedDir);
 else if(mode==='--coverage') await coverageRun(scriptedDir);
 else if(mode==='--gate-coverage') await coverageRun(gateDirs.paid);
 else if(mode==='--gate-reconcile'){
  for(const passDir of [gateDirs.scripted,gateDirs.paid]){
   console.log(passDir);
   await reconcileRun(passDir);
  }
 }else if(mode==='--compare'){
  const compared=gateCompare((await gradedRun(gateDirs.scripted)).rows,(await gradedRun(gateDirs.paid)).rows);
  console.log(JSON.stringify(compared,null,1));
 }else if(mode==='--fixture') await run({live:false,dir:scriptedDir,cap:30});
 else if(mode==='--live-best-effort-30') await run({live:true,dir:scriptedDir,cap:30});
 else if(mode==='--live-gate-5') await run({live:true,dir:gateDirs.paid,cap:5,gate:true});
 else if(mode==='--gate-review') await run({live:true,dir:gateDirs.paid,cap:5,gate:true,reviewOnly:true});
 else throw Error('explicit mode required');
}
