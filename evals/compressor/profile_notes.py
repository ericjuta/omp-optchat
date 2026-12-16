"""Local only. No text, filenames or identifiers in output."""
import json, re, sys, zlib
from statistics import mean
from pathlib import Path
from calibrate import cohort


def features(pair):
    text = '\n'.join(pair).lower()
    tokens = re.findall(r'[\w./#-]+', text)
    ids = {t for t in tokens if re.search(r'\d|\w[./_-]\w', t)}
    a,b = [set(re.findall(r'\w+',s.lower())) for s in pair]
    raw = text.encode()
    return [len(set(tokens))*100/len(raw),len(ids)*100/len(raw),
            len(a&b)/max(1,len(a|b)),len(zlib.compress(raw))/len(raw)]


def pool(paths):
    seen = set()
    for path in paths:
        key = path.stat().st_dev,path.stat().st_ino
        if key in seen: continue
        seen.add(key)
        rows,_ = cohort([path])
        if not rows: continue
        nodes = {}
        for file in sorted(path.parent.glob('tree/*.jsonl')):
            for line in file.open():
                r = json.loads(line)
                nodes[r['l'],r['i']] = r['text']
        parents = [(l,i) for l,i in nodes if l>0]
        for l,i in parents[-len(rows):]:
            pair = [nodes.get((l-1,2*i+j)) for j in range(2)]
            if all(pair): yield l,len('\n'.join(pair).encode()),pair


def compare(panel, candidates):
    matched=[]
    for case in panel:
        l,n=case['level'],case['sourceBytes']
        choices=[(abs(b-n),j) for j,(level,b,_) in enumerate(candidates) if level==l and abs(b-n)<=32]
        if choices:
            _,j=min(choices)
            matched.append((case['children'],candidates.pop(j)[2]))
    print('matched',len(matched),'distinct/100B ids/100B overlap compressed/raw')
    for col in zip(*matched):
        print(*[round(mean(xs),3) for xs in zip(*map(features,col))])

if __name__=='__main__':
    compare(json.load(open(sys.argv[1])),list(pool(map(Path,sys.argv[2:]))))
