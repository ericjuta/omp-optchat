import json,pathlib
root=pathlib.Path('evals/compressor/runs')
def load(day,name):return list(map(json.loads,open(root/('length-2026'+day)/(name+'.jsonl'))))
d={x['task'] for x in load('1205','length-lat-0169')}; src=lambda r:r['instruction'].split('<input>\n')[-1].split('\n</input>')[0]; seen={src(x) for x in load('1205','tasks') if x['id'] in d}
t={x['id']:x for x in load('1126','tasks')};print(len(seen))
for arm in ['base','cand']:
 rows=load('1126','length-'+arm);assert len({r['task'] for r in rows})==len(rows)==60 and all(not r.get('error') for r in rows)
 a=[r for r in rows if r['node']=='merge' and r['task'] not in d and src(t[r['task']]) not in seen]; print(arm,len(a),len(set(src(t[r['task']]) for r in a)),set(x['model'] for x in a));
 for big in [False,True]:
  b=[r for r in a if (t[r['task']]['inputBytes']>=825)==big];print(big,len(b),sum(r['bytes'][0]>512 for r in b))
print(sum(r['task'] in d for r in rows),sum(src(t[r['task']]) in seen for r in rows),sum(r['node']=='merge' for r in rows))
