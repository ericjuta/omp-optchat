import statistics as s, pathlib,json,collections
p=pathlib.Path('evals/compressor/runs/length-20261205')
def rows(name):return list(map(json.loads,open(p/(name+'.jsonl'))))
t={r['id']:r for r in rows('tasks')}; sets=[]
for v in ['0168','0169']:
 a=rows('length-lat-'+v);assert len(a)==60 and all(r['node']=='merge' and not r.get('error') for r in a)
 ids={r['task'] for r in a};assert len(ids)==60
 b={r['task'] for r in a if r['bytes'][0]>512};sets.append((ids,b))
 print(v,'first overs',len(b),'small',sum(512<r['bytes'][0]<=528 for r in a),'repeat',sum(len(r['bytes'])>=3 for r in a))
 for k in ['inputBytes','contextBytes','l']:
  med=s.median(t[i][k] for i in ids);h={i for i in ids if t[i][k]>=med};print(k,med,len(h),len(h&b))
assert sets[0][0]==sets[1][0];print('both miss',len(sets[0][1]&sets[1][1]))
import json,collections,pathlib
root=pathlib.Path.home()/'.omp/agent'
m=collections.defaultdict(collections.Counter); total=collections.Counter(); peak=0
for p in [root/'optchat',*root.glob('optchat-worktrees/*'),*root.glob('optchat-dirs/*')]:
 if p.is_symlink() or not (p/'metrics.jsonl').is_file() or '.archive' in p.name:continue
 active=False
 for line in open(p/'metrics.jsonl'):
  r=json.loads(line)
  if r.get('pluginVersion')!='0.18.0' or r.get('type')!='compressor' or r.get('model')!='codex-lb/gpt-6.1-terra' or r['at']>='2026-12-13T15:20':continue
  active=True;c=m[r['node']];c.update(calls=1,retries=int(r['attempt']>1),errors=int(bool(r.get('error'))))
  if r["node"]=="merge":c.update({r["attempt"]:1, "weighted"+str(r["attempt"]):10*(r["input"] or 0)+(r["cacheRead"] or 0)})
  if r["node"]=="merge" and r["attempt"]>1:c.update({r.get("retry") or "other":1,"retryInput":r["input"] or 0,"retryRead":r["cacheRead"] or 0})
  for k in ['input','cacheRead','output','cacheWrite']:c[k]+=r[k] or 0
print(m["merge"])
for level in [1,2,3]:
 for big in [False,True]:
  g={i for i in ids if min(t[i]["l"],3)==level and (t[i]["inputBytes"]>=825)==big};print(level,big,len(g),*[len(g&x) for _,x in sets])
