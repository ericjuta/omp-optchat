import { existsSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { check, distinct, hash, load, pin, read, type Snapshot } from './snapshot.ts';
import { probes } from './probes.ts';

export type Corpus = { split: 'development' | 'reserve'; snapshot: Snapshot; probesDigest: string }[];
export function discover(root: string): string[] {
  const result = [join(root, 'optchat')];
  for (const parent of ['optchat-worktrees', 'optchat-dirs']) {
    const dir = join(root, parent);
    if (!existsSync(dir)) continue;
    check(realpathSync(dir) === dir);
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (file.isDirectory()) result.push(join(dir, file.name));
    }
  }
  return result.filter(dir => existsSync(join(dir, 'view.json'))).sort();
}

export function freeze(dirs: string[]) {
  const corpus: Corpus = [];
  const counts = { discovered: dirs.length, short: 0, invalid: 0, shared: 0, sparse: 0, development: 0, reserve: 0 };
  const seen = new Set<string>();
  for (const dir of dirs) {
    try {
      const view = JSON.parse(read(join(dir, 'view.json')));
      if (view.length < 512) { counts.short++; continue; }
      const snapshot = pin(dir);
      const history = load(snapshot);
      const cases = probes(history);
      if (cases.filter(p => p.targets.length && p.category !== 'continuation').length < 2) { counts.sparse++; continue; }
      if (!distinct(history, seen)) { counts.shared++; continue; }
      const group = dir.replace(/\.\d{8}T\d{6}Z(?:[-.]\d+)?$/, '');
      const split = parseInt(hash(`fundamentals-v1:${group}`).slice(0, 8), 16) % 3 ? 'development' : 'reserve';
      corpus.push({ split, snapshot, probesDigest: hash(JSON.stringify(cases)) });
      counts[split]++;
    } catch { counts.invalid++; }
  }
  check(counts.development > 0 && counts.reserve > 0);
  return { corpus, counts };
}

// The manifest contains private paths. Only write it to a dedicated ignored directory.
export function privateOutput(output: string) {
  check(resolve('.') === resolve(import.meta.dir, '../..'));
  check(/^\.verify\/fundamentals-[a-zA-Z0-9_-]+\/index\.json$/.test(output));
  const parent = dirname(resolve(output));
  check(realpathSync(parent) === parent && (statSync(parent).mode & 0o077) === 0);
  return resolve(output);
}

if (import.meta.main) {
  try {
    const [root, output] = process.argv.slice(2);
    check(root && output && process.argv.length === 4);
    const destination = privateOutput(output);
    const { corpus, counts } = freeze(discover(realpathSync(root)));
    const bytes = JSON.stringify(corpus);
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ ...counts, digest: hash(bytes) }));
  } catch {
    console.error('Freeze failed. Check the local agent root, sample and new private output path.');
    process.exitCode = 1;
  }
}
