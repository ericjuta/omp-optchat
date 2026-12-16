import assert from 'node:assert/strict';
import {appendFileSync,writeFileSync} from 'node:fs';
import {compactNode,loadSnapshot,nodesBefore,runDir,utf8Bytes as bytes} from './lib.ts';
import {assistantTurn,call,Ledger,openModels,selectorOf,textOf} from './host.ts';
import {risk825Instruction} from './risk825.ts';
const live=process.argv.includes('--live');
const run=live?'risk825-live':'risk825-check', dir=runDir(run);
const snap=await loadSnapshot(run,'2b50e275f1c11f5afed8126e3d837076411013d8');
const fixtures=Array.from({length:24},(_,id)=>{
 const name='Atlas Birch Cove Dove Elm Fern Gale Hill Iris Jade Kite Lake Moss Nest Oak Pine Quartz Reed Sage Tide Vale Wren Yucca Zinc'.split(' ')[id]!;
 const category=id%4;
 const code=`${name}-${100+id}`;
 const [left,right]=[
 [`user: Cancel the old ${code} booking for Tuesday; do not pay the deposit.`,`echo: The clerk corrected the new date to Friday under ${code}R. Refund pending.`],
 [`user: Keep data/${name}/v${id}.csv unchanged. Only inspect a copy.`,`echo: Import with --map-${id} failed on a missing column. No rows written.`],
 [`talk: I suggested moving ${code} to Lyon. This was my suggestion, not user approval.`,`user: Keep ${code}B in Oslo. Do not confirm the transfer.`],
 [`user: Do not publish draft ${code} until legal review ends.`,`echo: Proof ${code}P rendered successfully but the legal review has not started.`]
 ][category]!;
 const probes=[[left.split(' ')[category===1?2:category===2?4:category===3?5:4],left],[category===1?`--map-${id}`:code+['R','','B','P'][category],right]];
 const rows=[left,right].map((lead,i)=>{
  let text=`${lead} Project ${name} covers the Montréal and Zürich offices. Both offices use the same weekly checklist. `+
  (i?`The afternoon log lists ${id+5} open items. Marta owns the schedule, not the final decision. The next update is due at noon on Monday. `:`The morning log lists ${id+7} open items. Luis checks the register on Thursday. The prior report was archived as ${name}.pdf. `)+
  `Project ${name} covers the Montréal and Zürich offices. Both offices use the same weekly checklist. `;
  for(const s of ['Local copies stay offline. ','The archive is read only. ','The notes are bilingual. ','Review is weekly. ','No fee. ']) if(bytes(text+s)<(id<12?446:509)) text+=s;
  text=text.trim();assert(bytes(text)<=512);assert(text.includes(probes[i]![0]!));return {i,l:0,text,size:bytes(text)};
 });
 const size=rows[0]!.size+rows[1]!.size+1;assert(id<12?size>=825&&size<896:size>=896&&size<=1025,`${id}:${size}`);
 return {id,category,rows,size,probes};
});
const json=JSON.stringify(fixtures);console.log('fixtures',new Bun.CryptoHasher('sha256').update(json).digest('hex'));
writeFileSync(dir+'/cases.json',json,{flag:live?'wx':'w'});
const terra='codex-lb/gpt-6.1-terra';
const models=await openModels({main:terra,judge:'@judge'});
try{
 const model=models.compressor;assert.equal(selectorOf(model),terra);
 const ledger=new Ledger(dir);let count=0;
 for(const {id,rows,size} of fixtures){
 const store={directory:'',rows,messages:rows.map(({i,text:t})=>{const [kind,...rest]=t.split(': '),text=rest.join(': ');return {i,kind:kind!,text,size:bytes(text),date:''}})};
 let first='';
 for(const adaptive of id%2?[true,false]:[false,true]){
 const attempts=[] as number[][];const controller=new AbortController();const start=performance.now();
 const final=await compactNode(snap,store,nodesBefore(store,2),{i:0,l:1,start:0,end:2},async (r,signal)=>{
 try{
 const cue=risk825Instruction(r);const initial=!attempts.length;
 assert.equal(cue!==r.instruction,initial);if(initial)assert.equal(r.mergeSample?.sourceBytes,size);
 const messages:any[]=[{role:'user',content:[...snap.viewBlocks(r.context,model),{type:'text',text:adaptive?cue:r.instruction}],timestamp:1}];
 for(const t of r.feedback)messages.push(assistantTurn(model,t.reply),{role:'user',content:[{type:'text',text:t.instruction}],timestamp:1});
 const context={systemPrompt:['You are a coding assistant.',snap.SYSTEM_BLOCK],messages};
 if(initial){const norm=JSON.stringify(context).replace('Combine repeated facts first. Keep distinct decisions, directives and source tags. Use this byte ruler:','(about 70 words), the length of this ruler:');if(first)assert.equal(norm,first);first=norm;}
 assert(++count<=240&&attempts.length<5);
 if(!live){attempts.push([0]);return initial?'x'.repeat(513):'ok';}
 appendFileSync(dir+'/calls',`${id} ${adaptive}\n`);
 const reply=await call(models,ledger,{phase:'compress',task:String(id),arm:adaptive?'C':'H',attempt:attempts.length+1},model,context,{signal:AbortSignal.any([signal,AbortSignal.timeout(180000)]),reasoning:snap.compressorReasoning(model,undefined),onPayload:(p,m)=>{const encoded=snap.encodeCachePayload(p,m??model);if(initial)assert(JSON.stringify(encoded).includes(adaptive?'Combine repeated facts first.':'(about 70 words)'));return encoded;}});
 assert.equal(reply.stopReason,'stop');const {input,cacheRead,cacheWrite,output}=reply.usage;
 assert([input,cacheRead,cacheWrite,output].every(n=>Number.isSafeInteger(n)&&n>=0)&&input+cacheRead>0&&output>0);
 const text=textOf(reply);assert(text.trim());attempts.push([bytes(text.trim()),input,cacheRead,cacheWrite,output]);return text;
 }catch(e){controller.abort();throw e;}
 },controller.signal);
 assert(final&&bytes(final)<=512&&!controller.signal.aborted);
 if(live)appendFileSync(dir+'/jobs',JSON.stringify({id,adaptive,attempts,final,ms:performance.now()-start})+'\n');
 }if(live)console.log(id+1,count);
 }console.log('complete',count);
}finally{models.close()}
