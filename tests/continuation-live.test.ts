import {test,expect} from 'bun:test';
import {Meter} from '../evals/continuation-live.ts';
import {review} from '../evals/continuation-review.ts';
test('pending calls count and unknown spend stops dispatch',()=>{
 const m=new Meter();const settle=m.reserve(100,100);expect(()=>settle(null)).toThrow();expect(()=>m.reserve(10,10)).toThrow();
 const n=new Meter();n.reserve(50000000,100);expect(()=>n.reserve(50000000,100)).toThrow();
});
test('fresh review on disagreement',async()=>{
 let calls=0;const result=await review([{id:'a0',arm:'full',answer:'unknown'}],async prompt=>{expect(prompt).not.toContain('"arm":');return JSON.stringify({decision:++calls===2,state:false,next:false,misleading:false,supported:false,quotes:[]})});expect(result.disagreements).toBe(1);expect(calls).toBe(3);
});
test('shutdown waits for outstanding usage even after host cancellation',async()=>{
 const {Drain}=await import('../evals/continuation-live.ts');const drain=new Drain();const p=Promise.withResolvers<number>();
 drain.track(p.promise);let closed=false;const wait=drain.wait().then(()=>{closed=true});await Promise.resolve();expect(closed).toBe(false);p.resolve(1);await wait;expect(closed).toBe(true);
});
