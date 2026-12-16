import assert from 'node:assert/strict';
import {appendFileSync,writeFileSync} from 'node:fs';
import {compactNode,loadSnapshot,nodesBefore,runDir,utf8Bytes as bytes} from './lib.ts';
import {assistantTurn,call,Ledger,openModels,selectorOf,textOf} from './host.ts';

const live=process.argv.includes('--live');
const run=live?'cal48-live':'cal48-check', dir=runDir(run);
const snap=await loadSnapshot(run,'2b50e275f1c11f5afed8126e3d837076411013d8');
const raw=await Bun.file(runDir('risk825-check')+'/../calibration.json').text();
assert.equal(new Bun.CryptoHasher('sha256').update(raw).digest('hex'),'fe1754d0cf3e10a70b02660020eafa32abc657c92a0986d0a8bf3567c17555c2');
const fixtures=JSON.parse(raw);assert.equal(fixtures.length,48);
writeFileSync(dir+'/cases.json',raw,{flag:live?'wx':'w'});
let spent=0;
const terra='codex-lb/gpt-6.1-terra';
const models=await openModels({main:terra,judge:'@judge'});
try{
 const model=models.compressor;assert.equal(selectorOf(model),terra);
 const ledger=new Ledger(dir);let count=0;
 for(const [id,f] of fixtures.entries()){
 const {level:l,history,prefix,sourceBytes:size}=f;
 const rows=f.children.map((text:string,i:number)=>({text,l:l-1,i:192+i,size:bytes(text)}));
 const startAt=96*2**l,end=startAt+2**l;
 const store={directory:'',rows,messages:Array.from({length:end},(_,i)=>({i,kind:'user',text:'synthetic',size:9,date:''}))};
 const lines=history.split('\n');assert(lines.length===98&&bytes(history)<=32000);
 for(let j=0;j<96;j++)assert(lines[j+1].startsWith(`${j*2**l}+${2**l}|`));
 const attempts=[] as number[][];const controller=new AbortController();const start=performance.now();
 const final=await compactNode(snap,store,nodesBefore(store,2),{i:96,l,start:startAt,end},async (r,signal)=>{
 try{
 const initial=!attempts.length;
 if(initial)assert.deepEqual(r.mergeSample,{sourceBytes:size,level:l,limitBytes:512});
 const blocks=snap.viewBlocks(history,model);assert.equal(blocks.map(b=>b.text).join(''),history);
 const messages:any[]=[{role:'user',content:[...blocks,{type:'text',text:r.instruction}],timestamp:1}];
 for(const t of r.feedback)messages.push(assistantTurn(model,t.reply),{role:'user',content:[{type:'text',text:t.instruction}],timestamp:1});
 const context={systemPrompt:[prefix,snap.SYSTEM_BLOCK],messages};
 assert(spent+4<=100);
 assert(++count<=240&&attempts.length<5);
 if(!live){attempts.push([0]);return initial?'x'.repeat(513):'ok';}
 appendFileSync(dir+'/calls',`${id} control\n`);
 const reply=await call(models,ledger,{phase:'compress',task:String(id),arm:'H',attempt:attempts.length+1},model,context,{signal:AbortSignal.any([signal,AbortSignal.timeout(180000)]),reasoning:snap.compressorReasoning(model,undefined),onPayload:(p,m)=>{const encoded=snap.encodeCachePayload(p,m??model);if(initial)assert(JSON.stringify(encoded).includes('(about 70 words)'));return encoded;}});
 assert.equal(reply.stopReason,'stop');const {input,cacheRead,cacheWrite,output}=reply.usage;
 assert([input,cacheRead,cacheWrite,output].every(n=>Number.isSafeInteger(n)&&n>=0)&&input+cacheRead>0&&output>0);
 spent+=(10*(input+cacheWrite)+cacheRead+40*output)/1e6;assert(spent<=100);
 const text=textOf(reply);assert(text.trim());attempts.push([bytes(text.trim()),input,cacheRead,cacheWrite,output]);return text;
 }catch(e){controller.abort();throw e;}
 },controller.signal);
 assert(final&&bytes(final)<=512&&!controller.signal.aborted);
 if(live)appendFileSync(dir+'/jobs',JSON.stringify({id,spent,attempts,final,ms:performance.now()-start})+'\n');
 if(live)console.log(id+1,count,spent);
 }console.log('complete',count);
}finally{models.close()}
