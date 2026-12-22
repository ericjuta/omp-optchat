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
  if r["node"]=="merge" and r["attempt"]>1:c.update({r.get("retry") or "other":1,"retryInput":r["input"] or 0,"retryRead":r["cacheRead"] or 0})
  for k in ['input','cacheRead','output','cacheWrite']:c[k]+=r[k] or 0
 if not active:continue
 nodes={}
 for f in sorted((p/'tree').glob('*.jsonl')):
  for line in open(f):
   a=json.loads(line);nodes[a['l'],a['i']]=a['size'],len(a['text'].encode())
 n=0
 while (0,n) in nodes:n+=1
 need=set(); eligible={(l,i) for l,i in nodes if l and (i+1)*2**l<=n and nodes[l-1,i*2][1]+nodes[l-1,i*2+1][1]+1>512}
 views={b:([],0) for b in (32000,128000)}
 for t in range(n):
  burst=0
  for b,(v,s) in views.items():
   v.append((0,t));s+=nodes[0,t][0]
   if s>b:
    while s>b//2:
     j=max((j for j,(l,i) in enumerate(v[:-1]) if not i%2 and v[j+1]==(l,i+1) and (l+1,i//2) in nodes),key=lambda j:(t+2)/2**v[j][0]-v[j][1],default=None)
     if j is None:break
     l,i=v[j];k=l+1,i//2;s+=nodes[k][0]-nodes[v[j]][0]-nodes[v[j+1]][0];v[j:j+2]=[k];burst+=int(k in eligible and k not in need);need.add(k)
   views[b]=v,s
  peak=max(peak,burst)
 total.update(stores=1,leaves=n,eligible=len(eligible),unused=len(eligible-need),long=int(n>1000),longeligible=len(eligible) if n>1000 else 0,longunused=len(eligible-need) if n>1000 else 0)
print(m,total,peak)
