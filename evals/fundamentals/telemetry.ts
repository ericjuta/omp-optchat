// Type imports only: the metrics module loads package metadata from disk via version.ts.
import type {
  CacheHookRow, CompressorUsage, HostCompactionOutcome, HostCutDecision, JudgmentGate, RequestRefusalRow,
} from '../../src/metrics.ts';

type Row = Record<string, unknown>;
type Bins<K extends string, V = number> = Record<K | 'unknown', V>;

function record(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Only index preallocated bins. In particular, never coerce an array or accept a prototype key.
function key<T extends { unknown: unknown }>(bins: T, value: unknown): keyof T {
  return typeof value === 'string' && Object.hasOwn(bins, value) ? value as keyof T : 'unknown';
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

type Measurement = { observed: number; total: number | null };

function measure(): Measurement {
  return { observed: 0, total: null };
}

function add(metric: Measurement, value: unknown) {
  if (!count(value)) return;
  metric.observed++;
  metric.total = (metric.total ?? 0) + value;
}

interface Usage {
  calls: number;
  reportedUsd: number | null;
  unknownCost: number;
  input: Measurement;
  output: Measurement;
}

function usage(): Usage {
  return { calls: 0, reportedUsd: null, unknownCost: 0, input: measure(), output: measure() };
}

function addUsage(total: Usage, row: Row, calls: number, usd: unknown, unknownCost: unknown) {
  total.calls += calls;
  add(total.input, row.input);
  add(total.output, row.output);
  // A malformed batch cannot establish how many calls were priced. A reported zero is valid.
  const priced = count(unknownCost) && unknownCost < calls;
  if (priced && typeof usd === 'number' && usd >= 0 && usd <= Number.MAX_SAFE_INTEGER) {
    total.unknownCost += unknownCost;
    total.reportedUsd = (total.reportedUsd ?? 0) + usd;
  } else {
    total.unknownCost += calls;
  }
}

interface CallUsage extends Usage {
  waitMs: Measurement;
  latencyMs: Measurement;
  cacheRead: Measurement;
  cacheWrite: Measurement;
  positiveCacheReads: number;
}

function callUsage(): CallUsage {
  return {
    ...usage(), waitMs: measure(), latencyMs: measure(), cacheRead: measure(), cacheWrite: measure(),
    positiveCacheReads: 0,
  };
}

function addCallUsage(total: CallUsage, row: Row) {
  addUsage(total, row, 1, row.costUsd, 0);
  add(total.waitMs, row.waitMs);
  add(total.latencyMs, row.latencyMs);
  add(total.cacheRead, row.cacheRead);
  add(total.cacheWrite, row.cacheWrite);
  if (count(row.cacheRead) && row.cacheRead > 0) total.positiveCacheReads++;
}

interface CompressorCalls extends CallUsage {
  first: number;
  retries: number;
  secondAttempts: number;
  unknownAttempt: number;
  byRetry: Bins<NonNullable<CompressorUsage['retry']>>;
  retryUsage: CallUsage;
}

function compressorCalls(): CompressorCalls {
  return {
    ...callUsage(), first: 0, retries: 0, secondAttempts: 0, unknownAttempt: 0,
    byRetry: { head: 0, length: 0, marker: 0, user: 0, unknown: 0 }, retryUsage: callUsage(),
  };
}

function addCall(total: CompressorCalls, row: Row) {
  addCallUsage(total, row);
  if (!count(row.attempt) || row.attempt === 0) total.unknownAttempt++;
  else if (row.attempt === 1) total.first++;
  else {
    total.retries++;
    if (row.attempt === 2) total.secondAttempts++;
    total.byRetry[key(total.byRetry, row.retry)]++;
    addCallUsage(total.retryUsage, row);
  }
}

const emptyMerges = { sampled: 0, unsampled: 0, overLimit: 0, overByAtMost16: 0, overByAtMost32: 0, overLimitPlusSixteenth: 0 };

// Compare trimmed bytes with the requested limit and the current allowance, not with an inferred
// outcome. Samples omit some first calls; retries have no join key and can reflect other defects.
function addFirstMerge(total: typeof emptyMerges, row: Row) {
  const s = row.mergeSample;
  if (!record(s) || !count(s.limitBytes) || !s.limitBytes || !count(s.replyBytes) || !s.replyBytes ||
      row.retry != null || (row.stopReason !== undefined && row.stopReason !== 'stop')) {
    total.unsampled++;
    return;
  }
  total.sampled++;
  const excess = s.replyBytes - s.limitBytes;
  if (excess <= 0) return;
  total.overLimit++;
  if (excess <= 16) total.overByAtMost16++;
  if (excess <= 32) total.overByAtMost32++;
  if (excess > Math.floor(s.limitBytes / 16)) total.overLimitPlusSixteenth++;
}

interface Judgments extends Usage {
  rows: number;
  failures: Measurement;
  ms: Measurement;
}

function judgments(): Judgments {
  return { ...usage(), rows: 0, failures: measure(), ms: measure() };
}

const emptyFlags = { yes: 0, no: 0, unknown: 0 };

function flag(bins: typeof emptyFlags, value: unknown) {
  bins[value === true ? 'yes' : value === false ? 'no' : 'unknown']++;
}

/**
 * One pass over already windowed metric rows. `observed` counts contributing rows, not calls
 * within judgment batches. Times are sums of recorded intervals, not elapsed session time.
 * There are no turn IDs, main response usage or explicit outage stand-in labels in this sink.
 */
export function telemetry(rows: Iterable<unknown>): unknown {
  const compressor = {
    ...compressorCalls(), legacy: 0,
    byNode: {
      leaf: compressorCalls(), merge: compressorCalls(), unknown: compressorCalls(),
    } satisfies Bins<CompressorUsage['node'], CompressorCalls>,
    firstMerges: { ...emptyMerges },
    byStop: { stop: 0, length: 0, toolUse: 0, error: 0, aborted: 0, unknown: 0 },
    refusalPrefixedErrors: 0,
  };
  const judge = {
    ...judgments(),
    byGate: {
      rules: judgments(), prefetch: judgments(), 'value-score': judgments(), recall: judgments(), unknown: judgments(),
    } satisfies Bins<JudgmentGate, Judgments>,
  };
  const rules = { rows: 0, added: { ...emptyFlags } };
  const cacheHooks = {
    rows: 0, waitMs: measure(),
    byRoute: { 'codex-lb': 0, other: 0, unknown: 0 } satisfies Bins<CacheHookRow['route']>,
    byMode: {
      unchanged: 0, 'anthropic-breakpoints': 0, 'responses-breakpoints': 0, 'codex-all-turns': 0, unknown: 0,
    } satisfies Bins<CacheHookRow['mode']>,
    byWait: { unsupported: 0, clear: 0, released: 0, timeout: 0, unknown: 0 } satisfies Bins<CacheHookRow['wait']>,
  };
  const refusals = {
    rows: 0, openTurn: { ...emptyFlags }, hasRecoveryPointer: { ...emptyFlags }, priorInTurnCut: { ...emptyFlags },
    byReason: {
      'tools-inactive': 0, 'turn-missing': 0, 'memory-failed': 0, 'memory-inactive': 0, 'memory-opening': 0,
      'memory-closed': 0, 'summary-failed': 0, 'settle-timeout': 0, 'unexpected-error': 0, unknown: 0,
    } satisfies Bins<RequestRefusalRow['reason']>,
    byReadiness: {
      ready: 0, 'catching-up': 0, 'provider-unavailable': 0, 'local-failure': 0, unknown: 0,
    } satisfies Bins<NonNullable<RequestRefusalRow['readiness']>['state']>,
    summaryFailedProviderUnavailable: 0,
  };
  const hostCompactions = {
    rows: 0,
    byOutcome: { marker: 0, 'cut-moved': 0, 'cut-in-turn': 0, cancelled: 0, unknown: 0 } satisfies Bins<HostCompactionOutcome>,
    byDecision: {
      'not-ready': 0, 'no-anchor': 0, 'anchor-not-dropped': 0, 'anchor-not-kept': 0, 'prior-in-turn-cut': 0,
      'leftover-summary': 0, 'no-older-history': 0, 'open-turn-larger': 0, 'anchor-cut-point': 0,
      'anchor-not-cut-point': 0, 'anchor-not-in-branch': 0, unknown: 0,
    } satisfies Bins<HostCutDecision>,
  };
  let ignoredRows = 0;
  for (const row of rows) {
    if (!record(row)) {
      ignoredRows++;
      continue;
    }
    // Mirror isCompressorRow for legacy sink lines, but don't treat arbitrary empty objects as calls.
    const legacy = !('type' in row) && ('costUsd' in row || 'node' in row || 'stopReason' in row || 'cacheRead' in row);
    switch (legacy ? 'compressor' : row.type) {
      case 'compressor':
        if (legacy) compressor.legacy++;
        addCall(compressor, row);
        addCall(compressor.byNode[key(compressor.byNode, row.node)], row);
        if (row.node === 'merge' && row.attempt === 1) addFirstMerge(compressor.firstMerges, row);
        compressor.byStop[key(compressor.byStop, row.stopReason)]++;
        if (row.stopReason === 'error' && typeof row.error === 'string' && row.error.startsWith('Refusal')) {
          compressor.refusalPrefixedErrors++;
        }
        break;
      case 'judgment':
        if (!count(row.calls) || !row.calls) {
          ignoredRows++;
          break;
        }
        // GateSpend.failed already increments calls and unknownCost. Never add failures again.
        for (const total of [judge, judge.byGate[key(judge.byGate, row.gate)]]) {
          total.rows++;
          addUsage(total, row, row.calls, row.reportedUsd, row.unknownCost);
          if (count(row.failures) && row.failures <= row.calls) add(total.failures, row.failures);
          add(total.ms, row.ms);
        }
        break;
      case 'rules':
        rules.rows++;
        flag(rules.added, row.added);
        break;
      case 'cache-hook':
        cacheHooks.rows++;
        cacheHooks.byMode[key(cacheHooks.byMode, row.mode)]++;
        cacheHooks.byRoute[key(cacheHooks.byRoute, row.route)]++;
        cacheHooks.byWait[key(cacheHooks.byWait, row.wait)]++;
        add(cacheHooks.waitMs, row.waitMs);
        break;
      case 'request-refusal': {
        refusals.rows++;
        refusals.byReason[key(refusals.byReason, row.reason)]++;
        const state = record(row.readiness) ? row.readiness.state : undefined;
        refusals.byReadiness[key(refusals.byReadiness, state)]++;
        if (row.reason === 'summary-failed' && state === 'provider-unavailable') refusals.summaryFailedProviderUnavailable++;
        flag(refusals.openTurn, row.openTurn);
        flag(refusals.hasRecoveryPointer, row.hasRecoveryPointer);
        flag(refusals.priorInTurnCut, row.priorInTurnCut);
        break;
      }
      case 'host-compaction':
        hostCompactions.rows++;
        hostCompactions.byOutcome[key(hostCompactions.byOutcome, row.outcome)]++;
        hostCompactions.byDecision[key(hostCompactions.byDecision, record(row.cut) ? row.cut.decision : undefined)]++;
        break;
      default:
        ignoredRows++;
    }
  }
  return { compressor, judge, rules, cacheHooks, refusals, hostCompactions, ignoredRows };
}
