import {test,expect} from 'bun:test';
import type {JudgmentRequest,Questions} from '@oh-my-pi/pi-ai';
import {judgePrompt,paidJudge,parseAnswers} from '../evals/continuation-judge.ts';
import {gateCompare} from '../evals/continuation-live.ts';
import {archive,panel} from '../evals/continuation.ts';

const request:JudgmentRequest<Questions>={
 state:{line:'0+2',text:'The release ships on Friday.'},
 questions:{
  relevant:{type:'noul',instructions:'Is this line relevant to the question?',criteria:{true:'it answers it',false:'it does not'}},
  label:{type:'choice',instructions:'Label the record',criteria:{decision:null,noise:'no lasting effect'}},
  weight:{type:'score',instructions:'How important is it',criteria:['low','medium','high']},
 },
};
const reply=(over:Record<string,unknown>={})=>JSON.stringify({answers:{
 relevant:{type:'noul',noul:0.8},
 label:{type:'choice',probabilities:{decision:1,noise:3}},
 weight:{type:'score',probabilities:{'0':0.1,'1':0.2,'2':0.7}},
 ...over,
}});

test('the prompt names every question with its rubric and carries the state as data',()=>{
 const prompt=judgePrompt(request);
 expect(prompt).toContain('relevant: {"type":"noul","noul":0.0}');
 expect(prompt).toContain('label: {"type":"choice","probabilities":{"decision":0.0,"noise":0.0}}');
 expect(prompt).toContain('weight: {"type":"score","probabilities":{"0":0.0,"1":0.0,"2":0.0}}');
 expect(prompt).toContain('noise: no lasting effect');
 expect(prompt).toContain('State: {"line":"0+2","text":"The release ships on Friday."}');
});

test('an answer set is read off its distributions',()=>{
 const answers=parseAnswers(request,reply());
 expect(answers.relevant).toEqual({type:'noul',noul:0.8});
 // Normalised, and the option name is the highest-probability one rather than a second field to trust.
 expect(answers.label).toEqual({type:'choice',choice:'noise',probabilities:{decision:0.25,noise:0.75},confidence:0.75});
 const weight=answers.weight;
 if(weight?.type!=='score')throw Error('expected a score answer');
 expect(weight.probabilities).toEqual({'0':0.1,'1':0.2,'2':0.7});
 expect(weight.confidence).toBe(0.7);
 expect(weight.score).toBeCloseTo(1.6,10);
 expect(parseAnswers(request,'```json\n'+reply()+'\n```')).toEqual(answers);
});

test('an unusable answer set is refused, never repaired',()=>{
 expect(()=>parseAnswers(request,'not json')).toThrow('invalid judgment');
 expect(()=>parseAnswers(request,'[]')).toThrow('invalid judgment');
 expect(()=>parseAnswers(request,JSON.stringify({answers:{relevant:{noul:0.5}}}))).toThrow('invalid judgment: label');
 expect(()=>parseAnswers(request,reply({relevant:{noul:1.5}}))).toThrow('invalid judgment: noul');
 expect(()=>parseAnswers(request,reply({relevant:{noul:'yes'}}))).toThrow('invalid judgment: noul');
 expect(()=>parseAnswers(request,reply({label:{probabilities:{decision:-1,noise:2}}}))).toThrow('invalid judgment: probability');
 expect(()=>parseAnswers(request,reply({label:{probabilities:{decision:0,noise:0}}}))).toThrow('invalid judgment: no probability mass');
 expect(()=>parseAnswers(request,reply({weight:{probabilities:{'0':1,'1':1}}}))).toThrow('invalid judgment: probability 2');
 expect(()=>parseAnswers(request,reply({weight:{probabilities:'none'}}))).toThrow('invalid judgment: probabilities');
});

test('the paid judge asks once, journals the cost it was charged and fails closed',async()=>{
 const asked:string[]=[];
 const judge=paidJudge(async(prompt,max)=>{
  asked.push(prompt);
  expect(max).toBe(512);
  return {content:reply(),latencyMs:7,cost:0.0012,input:120,output:9};
 });
 const result=await judge.judge(request);
 expect(asked.length).toBe(1);
 expect(judge.calls).toBe(1);
 expect(judge.latencyMs).toBe(7);
 expect(judge.cost).toBeCloseTo(0.0012,10);
 expect(result.usage.cost.total).toBeCloseTo(0.0012,10);
 expect(result.answers.label).toMatchObject({choice:'noise'});
 const failing=paidJudge(async()=>{asked.push('x');return {content:'nonsense',latencyMs:1,cost:0.001,input:1,output:1}});
 await expect(failing.judge(request)).rejects.toThrow('invalid judgment');
 // One request, then the arm stops: a retried sample would be a biased one.
 expect(asked.length).toBe(2);
 expect(failing.calls).toBe(1);
 const aborted=new AbortController();
 aborted.abort();
 await expect(failing.judge(request,{signal:aborted.signal})).rejects.toThrow('judge aborted');
 expect(failing.calls).toBe(1);
});

test('the gate comparison pairs the two arms per story',()=>{
 const {story,id}=panel()[0],{full}=archive(id,story.messages);
 const cite=(count:number)=>story.required.slice(0,count).map(index=>full[index].split(' ')[0]).join(' ');
 const row=(pass:boolean,cited:number)=>({id,arm:'optchat' as const,answer:cite(cited),pass,misleading:false});
 const report=gateCompare([row(false,1)],[row(true,2)]);
 expect(report.stories).toBe(1);
 expect(report.required).toBe(story.required.length);
 expect(report.covered).toEqual([1,2]);
 expect(report.mean).toEqual([1/story.required.length,2/story.required.length]);
 expect(report.passes).toEqual([0,1]);
 expect(report.coverageWin).toEqual([1,0,0]);
 expect(report.passWin).toEqual([1,0,0]);
 expect(gateCompare([row(true,1)],[row(true,1)])).toMatchObject({coverageWin:[0,1,0],passWin:[0,1,0]});
 expect(gateCompare([row(true,2)],[row(false,1)])).toMatchObject({coverageWin:[0,0,1],passWin:[0,0,1]});
 expect(gateCompare([{...row(false,1),arm:'full'}],[row(true,2)]).stories).toBe(0);
 expect(gateCompare([row(false,1)],[row(true,2)]).mean).not.toEqual(gateCompare([row(false,1)],[]).mean);
});

test('a box question is refused, because only a native judge can answer one',()=>{
 const boxed:JudgmentRequest<Questions>={state:'x',questions:{where:{type:'box',instructions:'Find the button',image:0}}};
 expect(()=>judgePrompt(boxed)).toThrow('native judge');
 expect(()=>parseAnswers(boxed,JSON.stringify({answers:{where:{type:'noul',noul:0.5}}}))).toThrow('native judge');
});
