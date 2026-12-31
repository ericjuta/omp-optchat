import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { discover } from './freeze.ts';
import { check, read } from './snapshot.ts';
import { telemetry } from './telemetry.ts';

function utc(text: unknown) {
  if (typeof text !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(text)) return NaN;
  const ms = Date.parse(text);
  return Number.isFinite(ms) && new Date(ms).toISOString() === text.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z') ? ms : NaN;
}

/** Rows outside this interval and rows without an explicit UTC timestamp never enter the audit. */
export function windowed(dirs: string[], from: number, until: number) {
  check(Number.isFinite(from) && from < until && Number.isFinite(until));
  const coverage = { directories: dirs.length, missing: 0, unreadable: 0, invalid: 0, outside: 0, matched: 0 };
  const storage = { writesFailed: 0, closes: 0, closesWithErrors: 0 };
  const versions = { '0.19.3': 0, '0.19.4': 0, '0.19.5': 0, other: 0 };
  function* rows() {
    for (const dir of dirs) {
      const file = join(dir, 'metrics.jsonl');
      if (!existsSync(file)) { coverage.missing++; continue; }
      let text: string;
      try { text = read(file); } catch { coverage.unreadable++; continue; }
      for (const line of text.split('\n')) {
        if (!line) continue;
        let row;
        try { row = JSON.parse(line); } catch { coverage.invalid++; continue; }
        const at = utc(row?.at);
        if (!Number.isFinite(at)) { coverage.invalid++; continue; }
        if (at < from || at >= until) { coverage.outside++; continue; }
        coverage.matched++;
        const v: unknown = row.pluginVersion;
        if (v === '0.19.3' || v === '0.19.4' || v === '0.19.5') versions[v]++;
        else versions.other++;
        if (row.type === 'store-write') storage.writesFailed++;
        else if (row.type === 'store-close') {
          storage.closes++;
          if (row.errors > 0) storage.closesWithErrors++;
        } else yield row;
      }
    }
  }
  const metrics = telemetry(rows());
  return { from, until, coverage, versions, storage, metrics };
}

if (import.meta.main) {
  try {
    const [root, from, until] = process.argv.slice(2);
    check(root && from?.endsWith('Z') && until?.endsWith('Z'));
    console.log(JSON.stringify(windowed(discover(realpathSync(root)), utc(from), utc(until))));
  } catch {
    console.error('Audit failed. Supply an agent root and UTC start and end.');
    process.exitCode = 1;
  }
}
