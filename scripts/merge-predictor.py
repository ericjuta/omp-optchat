"""Read one metrics.jsonl per active store. Never group attempts by time."""
import json
import sys
from pathlib import Path


def report(paths):
    total = large = overs = caught = missing = stores = 0
    seen = set()
    for path in paths:
        stat = path.stat()
        key = stat.st_dev, stat.st_ino
        if key in seen:
            continue
        seen.add(key)
        before = total
        with path.open() as stream:
            for line in stream:
                row = json.loads(line)
                if row.get("pluginVersion") != "0.19.0":
                    continue
                if (row.get('type'), row.get('model'), row.get('node'), row.get('attempt')) != (
                        'compressor', 'codex-lb/gpt-6.1-terra', 'merge', 1):
                    continue
                sample = row.get('mergeSample')
                if not sample:
                    missing += 1
                    continue
                if sample['limitBytes'] != 512:
                    continue
                if any(type(sample[k]) is not int or sample[k] <= 0 for k in
                       ('level', 'sourceBytes', 'replyBytes')) or sample['sourceBytes'] <= 512:
                    raise ValueError('invalid merge measurements')
                selected = sample['sourceBytes'] >= 825
                over = sample['replyBytes'] > 512
                total += 1
                large += selected
                overs += over
                caught += selected and over
        stores += total > before
    enough = stores >= 3 and total >= 200 and overs >= 30
    passes = 2 * large <= total and 10 * caught >= 7 * overs
    return dict(stores=stores, measured=total, unmeasured=missing, selected=large,
                overs=overs, caught=caught,
                screen=('pass' if passes else 'fail') if enough else 'insufficient')


if __name__ == '__main__':
    print(json.dumps(report(map(Path, sys.argv[1:]))))
