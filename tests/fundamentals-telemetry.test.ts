import { expect, test } from 'bun:test';
import { telemetry } from '../evals/fundamentals/telemetry.ts';
import type { CompressorUsage, JudgmentRow } from '../src/metrics.ts';

const call: CompressorUsage = {
  type: 'compressor', at: '2026-01-01T00:00:00Z', model: 'private/model',
  node: 'merge', attempt: 1, retry: null, stopReason: 'stop', error: null,
  input: 12, output: 4, cacheRead: 20, cacheWrite: 1, waitMs: 7, latencyMs: 23, costUsd: 0.25,
};
const batch: JudgmentRow = {
  type: 'judgment', at: call.at, gate: 'rules', calls: 5, failures: 1,
  input: 80, output: 12, ms: 41, reportedUsd: 0.125, unknownCost: 2,
};

test('one pass over mixed stores: provider calls, retry costs, timing and actual cache-read coverage', () => {
  function* stores() {
    yield call;
    yield { ...call, attempt: 2, retry: 'length', cacheRead: 0, costUsd: null };
    yield { type: 'store-close', waitedMs: 1000 };
    yield { ...call, attempt: 3, retry: 'head', cacheRead: undefined, costUsd: 0.125 };
    yield { node: 'leaf', attempt: 1, waitMs: 0, costUsd: 0, input: 0, output: 0 };
    yield { type: 'compressor', costUsd: null };
    yield { type: 'cache-hook', route: 'codex-lb', mode: 'codex-all-turns', wait: 'released', waitMs: 9 };
    yield { type: 'cache-hook', route: 'other', mode: 'unchanged', wait: 'timeout', waitMs: 20 };
  }
  expect(telemetry(stores())).toMatchObject({
    compressor: {
      calls: 5, first: 2, retries: 2, secondAttempts: 1, unknownAttempt: 1, legacy: 1,
      reportedUsd: 0.375, unknownCost: 2,
      retryUsage: {
        calls: 2, reportedUsd: 0.125, unknownCost: 1, cacheRead: { observed: 1, total: 0 }, positiveCacheReads: 0,
        waitMs: { observed: 2, total: 14 }, latencyMs: { observed: 2, total: 46 },
      },
      byRetry: { length: 1, head: 1, unknown: 0 },
      byNode: {
        merge: {
          calls: 3, first: 1, retries: 2, secondAttempts: 1, byRetry: { length: 1, head: 1 },
          retryUsage: { calls: 2, reportedUsd: 0.125, unknownCost: 1 },
        },
        leaf: { calls: 1, reportedUsd: 0, unknownCost: 0, cacheRead: { observed: 0, total: null } },
        unknown: { calls: 1, unknownCost: 1, reportedUsd: null },
      },
      input: { observed: 4, total: 36 }, output: { observed: 4, total: 12 },
      cacheRead: { observed: 2, total: 20 }, positiveCacheReads: 1, cacheWrite: { observed: 3, total: 3 },
      waitMs: { observed: 4, total: 21 }, latencyMs: { observed: 3, total: 69 },
    },
    cacheHooks: {
      rows: 2, waitMs: { observed: 2, total: 29 }, byRoute: { 'codex-lb': 1, other: 1 },
      byMode: { 'codex-all-turns': 1, unchanged: 1 }, byWait: { released: 1, timeout: 1 },
    },
    ignoredRows: 1,
  });
});

test('no observations, unpriced calls and explicitly reported zero have distinct aggregates', () => {
  const empty = { calls: 0, unknownCost: 0, reportedUsd: null };
  expect(telemetry([])).toMatchObject({ compressor: empty, judge: empty, ignoredRows: 0 });
  expect(telemetry([
    { type: 'compressor' }, { type: 'compressor', costUsd: null },
    { ...batch, calls: 1, failures: 0, unknownCost: 0, reportedUsd: 0, input: 0, output: 0, ms: 0 },
  ])).toMatchObject({
    compressor: { calls: 2, unknownCost: 2, reportedUsd: null, latencyMs: { observed: 0, total: null } },
    judge: { calls: 1, unknownCost: 0, reportedUsd: 0, input: { observed: 1, total: 0 }, ms: { observed: 1, total: 0 } },
  });
});

test('only measurable first merges count; requested limit and one-sixteenth boundaries vary by sample', () => {
  const merge = (replyBytes: number, limitBytes = 512) => ({
    ...call, mergeSample: { limitBytes, replyBytes, sourceBytes: 800, level: 2 },
  });
  expect(telemetry([
    merge(512), merge(528), merge(544), merge(545), merge(68, 64), merge(70, 65),
    call, merge(0), merge(20, 0), { ...merge(555), stopReason: 'length' },
    { ...merge(555), node: 'leaf' }, { ...merge(555), attempt: 2, retry: 'marker' },
  ])).toMatchObject({
    compressor: {
      firstMerges: { sampled: 6, unsampled: 4, overLimit: 5, overByAtMost16: 3, overByAtMost32: 4, overLimitPlusSixteenth: 2 },
      byNode: { merge: { first: 10, retries: 1, byRetry: { marker: 1 } } },
    },
  });
});

test('judgment rows are batches, including failed calls; rules triage is separate', () => {
  expect(telemetry([
    batch, { ...batch, calls: 2, failures: 0, unknownCost: 0, reportedUsd: 0 },
    { ...batch, gate: 'value-score', unknownCost: 5, reportedUsd: 0 },
    { ...batch, gate: 'prefetch' }, { ...batch, gate: 'recall' },
    { type: 'rules', added: false }, { type: 'rules', added: true },
  ])).toMatchObject({
    compressor: { calls: 0, cacheRead: { observed: 0, total: null } },
    judge: {
      rows: 5, calls: 22, failures: { observed: 5, total: 4 }, reportedUsd: 0.375, unknownCost: 11,
      byGate: {
        rules: {
          rows: 2, calls: 7, failures: { total: 1 }, input: { total: 160 }, output: { total: 24 },
          ms: { observed: 2, total: 82 }, reportedUsd: 0.125, unknownCost: 2,
        },
        'value-score': { calls: 5, reportedUsd: null, unknownCost: 5 },
        prefetch: { calls: 5 }, recall: { calls: 5 }, unknown: { calls: 0 },
      },
    },
    rules: { rows: 2, added: { yes: 1, no: 1 } },
  });
});

test('request refusals, readiness snapshots, turn flags and host cuts are distinct from compressor errors', () => {
  const refusal = { type: 'request-refusal', openTurn: true, priorInTurnCut: false, hasRecoveryPointer: true };
  const readiness = { state: 'provider-unavailable', missingLeaves: 3, queuedMerges: 1, capacity: 0 };
  expect(telemetry([
    { ...call, stopReason: 'error', error: 'Refusal: private' },
    { ...call, stopReason: 'error', error: 'provider-unavailable' },
    { ...call, stopReason: 'aborted', error: 'Refusal' },
    { ...refusal, reason: 'summary-failed', readiness },
    { ...refusal, reason: 'settle-timeout', readiness, priorInTurnCut: true },
    { ...refusal, reason: 'turn-missing', openTurn: false, hasRecoveryPointer: false },
    { type: 'host-compaction', outcome: 'cut-in-turn', cut: { decision: 'anchor-not-kept' } },
    { type: 'host-compaction', outcome: 'marker' },
  ])).toMatchObject({
    compressor: { byStop: { error: 2, aborted: 1 }, refusalPrefixedErrors: 1 },
    refusals: {
      rows: 3, byReason: { 'summary-failed': 1, 'settle-timeout': 1, 'turn-missing': 1 },
      byReadiness: { 'provider-unavailable': 2, unknown: 1 }, summaryFailedProviderUnavailable: 1,
      openTurn: { yes: 2, no: 1 }, priorInTurnCut: { yes: 1, no: 2 }, hasRecoveryPointer: { yes: 2, no: 1 },
    },
    hostCompactions: { rows: 2, byOutcome: { 'cut-in-turn': 1, marker: 1 }, byDecision: { 'anchor-not-kept': 1, unknown: 1 } },
  });
});

test('untrusted labels cannot expand the report or expose text; invalid measurements are not zeros', () => {
  const privateText = 'private/never-echo';
  const result = telemetry([
    null, [], 3, {}, privateText, { type: privateText }, { type: 'store-write', error: privateText },
    { ...call, pluginVersion: privateText, model: privateText, node: '__proto__', attempt: 2, retry: 'constructor',
      stopReason: privateText, error: privateText, cacheRead: -1, input: '5', waitMs: NaN, costUsd: Infinity },
    { ...batch, gate: ['rules'], unknownCost: -1 }, { ...batch, gate: 'toString', reportedUsd: null },
    { ...batch, calls: 1.5 }, { type: 'request-refusal', reason: privateText, readiness: { state: 'constructor' } },
    { type: 'cache-hook', mode: privateText, route: 'toString', wait: '__proto__', cacheRead: 99 },
    { type: 'host-compaction', outcome: privateText, cut: { decision: privateText } },
  ]);
  expect(result).toMatchObject({
    ignoredRows: 8,
    compressor: {
      calls: 1, unknownCost: 1, reportedUsd: null, waitMs: { observed: 0, total: null },
      cacheRead: { observed: 0, total: null }, input: { observed: 0, total: null },
      byNode: { unknown: { calls: 1 } }, byRetry: { unknown: 1 }, byStop: { unknown: 1 },
    },
    judge: { byGate: { unknown: { calls: 10, unknownCost: 10, reportedUsd: null } } },
    refusals: { byReason: { unknown: 1 }, byReadiness: { unknown: 1 } },
    cacheHooks: { byWait: { unknown: 1 }, byMode: { unknown: 1 }, byRoute: { unknown: 1 } },
    hostCompactions: { byDecision: { unknown: 1 }, byOutcome: { unknown: 1 } },
  });
  expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  // Keys are constant even for an empty window; all leaves are counts, numeric sums or null.
  function shape(value: unknown): unknown {
    if (value === null || typeof value === 'number') return null;
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error('non-aggregate output');
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
  }
  expect(shape(result)).toEqual(shape(telemetry([])));
});
