import {AuthStorage} from '@oh-my-pi/pi-ai';
import {appendFileSync,mkdirSync} from 'node:fs';
import {Harness,messagesOf,viewContent} from '../tests/helpers/system1-chat.ts';
import {startCompressorServer} from '../tests/helpers/compressor-server.ts';
import {freeze,trials} from './continuation.ts';
import {frozen} from './continuation-run.ts';
import type {Answer} from './continuation-grade.ts';
const model='openai/gpt-4.1-mini', dir='.verify/continuation-live-v2';
const log=(file:string,data:unknown)=>appendFileSync(`${dir}/${file}.jsonl`,JSON.stringify(data)+'\n',{mode:0o600});
export class Meter {
 spent=0; pending=0; stopped=false;
 reserve(bytes:number,max:number){
  const amount=((bytes+4096)*0.4+max*1.6)/1e6;
  if(this.stopped||!Number.isSafeInteger(bytes)||bytes<1||!Number.isSafeInteger(max)||max<1||this.spent+this.pending+amount>30){this.stopped=true;throw Error('budget stop')}
  this.pending+=amount;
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
const meter=new Meter();
const tools=['zoom','chat_search'].map(name=>({type:'function',function:{name,description:name==='zoom'?'Read n original records from zero-based id':'Find records by keyword',parameters:{type:'object',properties:name==='zoom'?{id:{type:'integer'},n:{type:'integer'}}:{text:{type:'string'},kind:{type:'string',enum:['user']}},required:name==='zoom'?['id','n']:['text','kind']}}}));
function consumed():boolean{return true}
async function run(live:boolean){
 if(freeze()!==frozen) throw Error('panel changed');
 let key='';
 if(live){
  if(consumed())throw Error('pilot allocation closed: no new dispatch');
  const db=await AuthStorage.create(process.env.HOME+'/.omp/agent/agent.db');
  try{await db.reload();key=await db.getApiKey('openrouter')??''}finally{db.close()}
  if(!key)throw Error('no route');
  mkdirSync(dir,{mode:0o700});
 }
 let trial='',seq=0;
 async function send(messages:any[],kind:string,max:number,allow=false):Promise<any>{
  if(!live)return {content:kind==='compress'?'Archive entry.':'fixture'};
  const body=JSON.stringify({model,messages,temperature:0,max_tokens:max,provider:{max_price:{prompt:0.4,completion:1.6}},...(allow?{tools}:{}),...(kind==='review'?{response_format:{type:'json_object'}}:{})});
  const settle=meter.reserve(Buffer.byteLength(body),max),id=++seq;
  try{
   log('ledger',{id,trial,kind,reserved:meter.pending,spent:meter.spent});
   const res=await fetch('https://openrouter.ai/api/v1/chat/completions',{method:'POST',redirect:'error',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body,signal:AbortSignal.timeout(60000)});
   if(!res.ok)throw Error(`HTTP ${res.status}`);
   const data=await res.json() as any;
   settle(data.usage?.cost);log('ledger',{id,trial,kind,usage:data.usage,model:data.model,spent:meter.spent});
   if(data.model!==model||!['stop','tool_calls'].includes(data.choices?.[0]?.finish_reason)) throw Error('invalid completion');
   return data.choices[0].message;
  }catch(e){meter.stopped=true;throw Error(e instanceof Error&&/^HTTP \d+$/.test(e.message)?e.message:'dispatch or accounting failure')}
 }
 const rows:Answer[]=[];
 for(const t of trials().slice(0,live?90:3)){
  if(rows.length%3===0&&meter.spent>27)break;
  trial=t.id+'-'+t.arm;
  const drain=new Drain(),h=new Harness(),ack='Archive received.';
  try{
   let archive=t.records.join('\n');let lookup:((name:string,args:any)=>Promise<string>)|undefined;
   if(t.arm==='optchat'){
    const compressor=await startCompressorServer([],async body=>{
     try{return (await drain.track(send(body.messages as any[],'compress',512))).content as string}catch{meter.stopped=true;return ''}
    });h.servers.push(compressor);
    const {host}=await h.open({compressor,flags:{'optchat-view-bytes':'128000'}});
    const prefix=t.records.map(text=>host.user(text));await host.context(prefix);
    const closed=[...prefix,host.assistant(ack)];await host.fire('agent_end',{messages:closed,willContinue:false});
    archive=JSON.parse(viewContent(messagesOf(await host.context([...closed,host.user(t.prompt)])))).map((p:any)=>p.text).join('');
    if(!compressor.bodies.length||!archive.includes('0+')||meter.stopped)throw Error('compression failed');
    lookup=async(name,args)=>{if(!['zoom','chat_search'].includes(name))throw Error('unknown tool');return host.callTool(name,args)};
   }
   const messages:any[]=[{role:'user',content:archive},{role:'assistant',content:ack},{role:'user',content:t.prompt}];
   for(let turn=0;turn<=4;turn++){
    const m=await send(messages,'answer',1400,!!lookup&&turn<4);
    if(!m.tool_calls?.length){if(!m.content?.trim())throw Error('empty');const row={id:t.id,arm:t.arm,answer:m.content};rows.push(row);if(live)log('answers',row);break}
    if(!lookup||turn===4)throw Error('unexpected tool');messages.push(m);
    for(const c of m.tool_calls){const text=await lookup(c.function.name,JSON.parse(c.function.arguments));messages.push({role:'tool',tool_call_id:c.id,content:text.slice(0,16384)});if(live)log('tools',{trial,name:c.function.name,bytes:text.length})}
   }
  }finally{try{await h.close()}finally{await drain.wait()}}
  console.log(trial,meter.spent);if(meter.stopped||meter.pending>1e-7)throw Error('stop');
 }
 if(live){const {review}=await import('./continuation-review.ts');trial='blind';log('report',await review(rows,async prompt=>(await send([{role:'user',content:prompt}],'review',2048)).content))}
}
if(import.meta.main){const mode=process.argv.slice(2).join(' ');if(!['--fixture','--live-best-effort-30'].includes(mode))throw Error('explicit mode required');await run(mode!=='--fixture')}
