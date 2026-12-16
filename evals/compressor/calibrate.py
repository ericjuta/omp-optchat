"""Offline only. Read numeric metrics, emit synthetic merges. No provider or chat access."""
import json, math, random, statistics, sys
from pathlib import Path


def cohort(paths):
    seen, first, retries = set(), [], []
    for path in paths:
        s = path.stat()
        key = s.st_dev, s.st_ino
        if key in seen:
            continue
        seen.add(key)
        for line in path.open():
            r = json.loads(line)
            if [r.get(k) for k in ('type','pluginVersion','model','node')] != [
                    'compressor','0.19.0','codex-lb/gpt-6.1-terra','merge']:
                continue
            if r['attempt'] > 1:
                retries.append(r)
                continue
            m = r.get('mergeSample')
            if not m or m['limitBytes'] != 512:
                raise ValueError('incomplete or mixed cohort')
            first.append((m['level'], m['sourceBytes'], r['input']+r['cacheRead']+r['cacheWrite'], m['replyBytes']>512))
    return first, retries


def panel(rows, n=48):
    # Systematic sampling across size band, depth and request size. Never use reply size.
    ordered = sorted((b>=825,l,t,b) for l,b,t,_ in rows)
    if len(rows)<n:
        raise ValueError('too few merges')
    rng = random.Random(825)
    sample = [ordered[math.floor((i+.5)*len(rows)/n)] for i in range(n)]
    rng.shuffle(sample)
    return sample


def note(lead, budget, density, rng):
    text = lead
    names = 'June Kai Ari Lee Bea Ana Jo Ray'.split()
    for j in range(30):
        k = rng.randrange(100,999)
        more = rng.choice([
            f' {rng.choice(names)} paused job #{k}.', f' src/unit{k}.ts:{j+1} failed CI.',
            f' {k} rows, 2 skipped.', f' --batch={k} only in staging.', f' Zürich #{k}: 3/7 passed.'
        ] if density else [
            ' The team will meet again on Tuesday.', ' Review is still pending.',
            ' The log is available for review.', ' No change to the plan.'
        ])
        if len((text+more).encode())>budget:
            break
        text += more
    # Fixed-width synthetic build reference, not whitespace padding.
    gap = budget-len(text.encode())
    if gap:
        text += ' ' + ''.join(rng.choices('abcdef0123456789',k=gap-1)) if gap>1 else '.'
    assert len(text.encode())==budget<=512
    return text


def context(i, level, tokens):
    # Approximate token scale only. Measure the actual wire before judging calibration.
    rng = random.Random(800+i%2)
    lines = []
    for j in range(96):
        role = ['user','talk','echo','tool'][j%4]
        msg = note(f'{role}: Check batch {j+500}.', 280, j%3!=0, rng)
        lines.append(f'{j*2**level}+{2**level}|{msg}')
    chat = '<chat>\n'+'\n'.join(lines)+'\n</chat>'
    assert len(chat.encode()) <= 32000
    # Two shared prefix families model the observed small and large modes.
    count = 900 if tokens < 85000 else 2700
    prefix = '\n'.join(f'Component {k}: reports outstanding imports for project {k+17}. '
                       f'The staging registry tracks pending jobs, test failures, and review deadlines. '
                       f'Owner: team {k%31}. Reference: module_{k}.ts.' for k in range(count))
    return prefix, chat


def cases(rows):
    for i, (_,level,tokens,size) in enumerate(panel(rows)):
        rng = random.Random(i)
        left = rng.randint(max(128,size-513),min(512,size-129))
        topic = ['export','migration','release','invoice','archive','sync','restore','handoff'][i%8]
        ref = f'{topic}-{i+200}'
        a,b = [
            (f'talk: Proposed {ref} for Friday.',f'user: Do not schedule {ref} until review.'),
            (f'user: Inspect {ref}.csv only.',f'echo: {ref}.csv read failed. No write.'),
            (f'echo: {ref} passed staging.',f'user: Hold {ref} in production.'),
            (f'user: Cancel {ref}.',f'echo: Cancellation of {ref} failed. Still pending.')
        ][i%4]
        dense = i%3!=0
        children = [note(a,left,dense,rng),note(b,size-left-1,dense,rng)]
        assert len('\n'.join(children).encode())==size
        prefix, history = context(i,level,tokens)
        yield dict(prefix=prefix,history=history,level=level,sourceBytes=size,requestTokenTarget=tokens,dense=dense,
                   children=children,probes=[a,b])


if __name__=='__main__':
    rows, retries = cohort(map(Path,sys.argv[1:]))
    sample = list(cases(rows))
    for name,data in [('observed',rows),('panel',[(c['level'],c['sourceBytes'],c['requestTokenTarget'],None) for c in sample])]:
        print(name,len(data),'large',sum(b>=825 for _,b,_,_ in data),'deep',sum(l>=3 for l,_,_,_ in data),'median tokens',statistics.median(t for _,_,t,_ in data),file=sys.stderr)
    print('overs',sum(r[-1] for r in rows),'retries',len(retries),file=sys.stderr)
    for group in (2,3):
        rr=[r for r in retries if min(3,r['attempt'])==group]
        print('attempt',group,'count',len(rr),'errors',sum(bool(r['error']) for r in rr),
              [sum(r[k] for r in rr if not r['error']) for k in ('input','cacheRead','cacheWrite','output')],file=sys.stderr)
    print(json.dumps(sample,ensure_ascii=False))
