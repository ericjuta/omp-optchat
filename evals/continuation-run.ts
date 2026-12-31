// Local mechanics check only. No provider adapter or paid grading.
import { Harness, messagesOf, viewContent } from '../tests/helpers/system1-chat.ts';
import { bytes, freeze, trials } from './continuation.ts';

export const frozen='eaf8bf0f31fc379b008d17256d0e9b1af7d7f5a7bb7f1d690975f5d0b9d4212c';
export async function fixture(count:number){
 if(!Number.isInteger(count)||count<1||count>30||freeze()!==frozen) throw Error('invalid count or changed panel');
 const rows=trials();
 for(let i=0;i<count;i++){
  const group=rows.slice(3*i,3*i+3);
  const arm=(name:string)=>group.find(r=>r.arm===name)!;
  const source=arm('full').records;
  const recent=arm('recent').records;
  const request=arm('optchat');
  if(bytes(recent)>128000 || source.slice(-recent.length).join('\n')!==recent.join('\n') || source.join('\n')!==request.records.join('\n')) throw Error('control mismatch');
  const h=new Harness();
  try {
   const {host,compressor}=await h.open({flags:{'optchat-view-bytes':'128000'},compressorFallback:()=> 'Archive entry.'});
   const prefix=request.records.map(text=>host.user(text));
   await host.context(prefix);
   await host.fire("agent_end",{messages:[...prefix,host.assistant("Archive received.")],willContinue:false});
   const view=viewContent(messagesOf(await host.context([...prefix,host.assistant("Archive received."),host.user(request.prompt)])));
   if(!compressor.bodies.length || !view.includes('Archive entry.')) throw Error('no compressed archive');
   for(const index of [0,source.length-1]){
    const original=await host.callTool('zoom',{id:index,n:1});
    if(!original.includes(source[index])) throw Error('archive boundary missing');
   }
   console.log(JSON.stringify({id:request.id,full:bytes(source),recent:bytes(recent),viewJson:Buffer.byteLength(view),fixtureCalls:compressor.bodies.length}));
  } finally {await h.close();}
 }
}
if(import.meta.main){
 const [mode,count,...rest]=process.argv.slice(2);
 if(mode!=='--fixture'||rest.length) throw Error('fixture only: no verified billing authority');
 await fixture(Number(count??1));
}
