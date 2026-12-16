"""Transform only the frozen synthetic panel. No store access."""
import hashlib, json, random, sys
from pathlib import Path


def vary(case, rng):
    actors = 'Ana Bo Cy Dev Ed Fay Gus Hal Ivy Jin Kim Lou Max Nat Ori Pat Rae Sky Tim Uma Val Wes Zoe'.split()
    verbs = 'paused rejected restored checked moved blocked merged approved deferred filed reopened audited flagged cleared linked removed split copied backed sealed reviewed pinned'.split()
    things = 'cache index queue draft log build route archive mirror alert task timer schema backup key patch test hook rule lock filter report tag gate'.split()
    states = ['CI red','no proof','not live','QA pending','retry due','owner away','check date','slow reads','disk full','stale data','no ETA','drift seen','needs signoff','bad link','lost trace','fix ready','wrong ID','no reply','skip deploy','hold push']
    for seq in actors,verbs,things,states: rng.shuffle(seq)
    def note(lead,n):
        text = lead
        while n-len(text)>=40:
            k = rng.randrange(10,999)
            item = things.pop() if things else 'job'
            ref = f"#{k}" if k%2 else "again"
            more = f' {rng.choice(actors)} {rng.choice(verbs)} {item} {ref}; {rng.choice(states)}.'
            if len(text+more)>n: break
            text += more
        gap=n-len(text)
        if gap>1: text+=' '+''.join(rng.choices('abcdef0123456789',k=gap-1))
        elif gap: text+='.'
        assert len(text.encode())==n<=512 and text.startswith(lead)
        return text
    case['children']=[note(p,len(s.encode())) for p,s in zip(case['probes'],case['children'],strict=True)]
    assert len('\n'.join(case['children']).encode())==case['sourceBytes']
    case.pop('dense')

if __name__=='__main__':
    data=Path(sys.argv[1]).read_bytes()
    if hashlib.sha256(data).hexdigest()!='fe1754d0cf3e10a70b02660020eafa32abc657c92a0986d0a8bf3567c17555c2':
        sys.exit('not the frozen synthetic control')
    panel=json.loads(data)
    rng=random.Random(48)
    for case in panel: vary(case,rng)
    print(json.dumps(panel,ensure_ascii=False))
