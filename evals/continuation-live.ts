import {AuthStorage} from '@oh-my-pi/pi-ai';
import {appendFileSync,mkdirSync} from 'node:fs';
import {Harness,messagesOf,viewContent} from '../tests/helpers/system1-chat.ts';
import {startCompressorServer} from '../tests/helpers/compressor-server.ts';
import {freeze,panel,trials} from './continuation.ts';
import {frozen} from './continuation-run.ts';
import {attribution,type Answer,type Arm} from './continuation-grade.ts';
const model='openai/gpt-4.1-mini', dir='.verify/continuation-live-v3';
const log=(file:string,data:unknown)=>appendFileSync(`${dir}/${file}.jsonl`,JSON.stringify(data)+'\n',{mode:0o600});
export class Meter {
 spent=0; pending=0; stopped=false;
 /** Amount reserved by the most recent call, so the caller can journal it before dispatch. */
 last=0;
 reserve(bytes:number,max:number){
  const amount=((bytes+4096)*0.4+max*1.6)/1e6;
  if(this.stopped||!Number.isSafeInteger(bytes)||bytes<1||!Number.isSafeInteger(max)||max<1||this.spent+this.pending+amount>30){this.stopped=true;throw Error('budget stop')}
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
 let spend=0,close:number[]|undefined;
 for(const row of rows){
  if(row.kind==='close'&&Array.isArray(row.missing)){close=row.missing;continue}
  if(typeof row.id!=='number')continue;
  if(row.usage){receipts.set(row.id,row.generation??null);if(typeof row.spent==='number')spend=row.spent}
  else open.set(row.id,typeof row.amount==='number'?row.amount:null);
 }
 const unpaired=[...open].filter(([id])=>!receipts.has(id)).map(([id,amount])=>({id,amount}));
 return {
  reserved:open.size,receipts:receipts.size,spend,unpaired,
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
/** Answers one compressor request and fails closed: a rejected request stops the run and yields no summary. */
export function compressorFallback(drain:Drain,send:(messages:unknown[],kind:string,max:number)=>Promise<{content?:string}>,meter:Meter){
 return async (body:Record<string,unknown>)=>{
  try{
   if(!Array.isArray(body.messages)) throw Error('invalid compressor request');
   return (await drain.track(send(body.messages,'compress',512))).content??'';
  }catch{meter.stopped=true;return ''}
 };
}
const meter=new Meter();
const tools=['zoom','chat_search'].map(name=>({type:'function',function:{name,description:name==='zoom'?'Read n original records from zero-based id':'Find records by keyword',parameters:{type:'object',properties:name==='zoom'?{id:{type:'integer'},n:{type:'integer'}}:{text:{type:'string'},kind:{type:'string',enum:['user']}},required:name==='zoom'?['id','n']:['text','kind']}}}));
/** The pilot answered the first triple; a resume continues after it instead of repeating it. */
const answered=3;
async function run(live:boolean){
 if(freeze()!==frozen) throw Error('panel changed');
 let key='';
 if(live){
  const db=await AuthStorage.create(process.env.HOME+'/.omp/agent/agent.db');
  try{await db.reload();key=await db.getApiKey('openrouter')??''}finally{db.close()}
  if(!key)throw Error('no route');
  mkdirSync(dir,{recursive:true,mode:0o700});
 }
 const rows:Answer[]=[];
 if(live){
  const text=await Bun.file(`${dir}/answers.jsonl`).text().catch(()=>'');
  for(const line of text.trim().split('\n')) if(line) rows.push(JSON.parse(line) as Answer);
  // A killed run leaves billed requests behind. Carry its spend and its unpaired reservations into the cap.
  const ledger=await Bun.file(`${dir}/ledger.jsonl`).text().catch(()=>'');
  const earlier=reconcile(ledger.trim()?ledger.trim().split('\n').map(line=>JSON.parse(line) as LedgerRow):[]);
  meter.spent=earlier.spend+earlier.unpairedKnown;
  if(meter.spent>27)throw Error('ceiling reached');
 }
 let trial='',seq=0;
 async function send(messages:unknown[],kind:string,max:number,allow=false):Promise<{content?:string;tool_calls?:{id:string;function:{name:string;arguments:string}}[]}>{
  if(!live)return {content:kind==='compress'?'Archive entry.':'fixture'};
  const body=JSON.stringify({model,messages,temperature:0,max_tokens:max,provider:{max_price:{prompt:0.4,completion:1.6}},...(allow?{tools}:{}),...(kind==='review'?{response_format:{type:'json_object'}}:{})});
  const settle=meter.reserve(Buffer.byteLength(body),max),id=++seq;
  try{
   log('ledger',{id,trial,kind,amount:meter.last,reserved:meter.pending,spent:meter.spent,at:Date.now()});
   const res=await fetch('https://openrouter.ai/api/v1/chat/completions',{method:'POST',redirect:'error',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body,signal:AbortSignal.timeout(60000)});
   if(!res.ok)throw Error(`HTTP ${res.status}`);
   const data=await res.json() as any;
   settle(data.usage?.cost);
   log('ledger',{id,trial,kind,usage:data.usage,model:data.model,spent:meter.spent,at:Date.now(),generation:typeof data.id==='string'?data.id:null,requestId:res.headers.get('x-request-id')});
   if(data.model!==model||!['stop','tool_calls'].includes(data.choices?.[0]?.finish_reason)) throw Error('invalid completion');
   return data.choices[0].message;
  }catch(e){meter.stopped=true;throw Error(e instanceof Error&&/^HTTP \d+$/.test(e.message)?e.message:'dispatch or accounting failure')}
 }
 const answeredTrials=new Set(rows.map(row=>row.id+'-'+row.arm));
 for(const [index,t] of trials().entries()){
  if(live&&(index<answered||answeredTrials.has(t.id+'-'+t.arm)))continue;
  if(!live&&index>=3)break;
  if(meter.spent>27)break;
  trial=t.id+'-'+t.arm;
  const drain=new Drain(),h=new Harness(),ack='Archive received.';
  try{
   let archive=t.records.join('\n');let lookup:((name:string,args:unknown)=>Promise<string>)|undefined;
   if(t.arm==='optchat'){
    const compressor=await startCompressorServer([],compressorFallback(drain,send,meter));h.servers.push(compressor);
    const {host}=await h.open({compressor,flags:{'optchat-view-bytes':'128000'}});
    const prefix=t.records.map(text=>host.user(text));await host.context(prefix);
    const closed=[...prefix,host.assistant(ack)];await host.fire('agent_end',{messages:closed,willContinue:false});
    archive=JSON.parse(viewContent(messagesOf(await host.context([...closed,host.user(t.prompt)])))).map((p:any)=>p.text).join('');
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
    if(!m.tool_calls?.length){if(!m.content?.trim())throw Error('empty');const row={id:t.id,arm:t.arm,answer:m.content};rows.push(row);if(live)log('answers',row);break}
    if(!lookup||turn===4)throw Error('unexpected tool');messages.push(m);
    for(const c of m.tool_calls){const text=await toolReply(lookup,c);messages.push({role:'tool',tool_call_id:c.id,content:text.slice(0,16384)});if(live)log('tools',{trial,name:c.function.name,bytes:text.length,error:text.startsWith('tool error:')})}
   }
  }finally{try{await h.close()}finally{await drain.wait()}}
  console.log(trial,meter.spent);if(meter.stopped||meter.pending>1e-7)throw Error('stop');
 }
 if(live){
  const {review}=await import('./continuation-review.ts');
  const saltFile=`${dir}/salt`,votesFile=`${dir}/reviews.jsonl`;
  const salt=(await Bun.file(saltFile).text().catch(()=>''))||crypto.randomUUID();
  await Bun.write(saltFile,salt);
  const saved=await Bun.file(votesFile).text().catch(()=>'');
  trial='blind';
  // A failed review call must not discard the packets already paid for.
  log('report',await review(rows,async prompt=>(await send([{role:'user',content:prompt}],'review',2048)).content??'',{
   salt,
   votes:saved.trim()?saved.trim().split('\n').map(line=>JSON.parse(line)):[],
   record:vote=>log('reviews',vote),
  }));
 }
}
async function coverageRun(){
 const text=await Bun.file(`${dir}/answers.jsonl`).text().catch(()=>'');
 const rows=text.trim()?text.trim().split('\n').map(line=>JSON.parse(line) as Answer):[];
 console.log(JSON.stringify(coverage(rows),null,1));
}
/** Reads the run's ledger, prints the reconciliation, and records which ids were unpaired at this close. */
async function reconcileRun(){
 const file=`${dir}/ledger.jsonl`,text=await Bun.file(file).text().catch(()=>'');
 const rows=text.trim()?text.trim().split('\n').map(line=>JSON.parse(line) as LedgerRow):[];
 const report=reconcile(rows),unpaired=report.unpaired.map(row=>row.id);
 if(unpaired.length&&unpaired.join()!==(report.closedWith??[]).join()) log('ledger',{kind:'close',at:Date.now(),missing:unpaired});
 console.log(JSON.stringify(report,null,1));
}
if(import.meta.main){
 const mode=process.argv.slice(2).join(' ');
 if(mode==='--reconcile') await reconcileRun();
 else if(mode==='--coverage') await coverageRun();
 else if(!['--fixture','--live-best-effort-30'].includes(mode)) throw Error('explicit mode required');
 else await run(mode!=='--fixture');
}
