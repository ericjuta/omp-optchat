import type { Judge, JudgeOptions, JudgmentRequest, JudgmentResult, Questions, Usage } from "@oh-my-pi/pi-ai";
import type { GateConfig } from "../config.js";
import type { JudgmentRow } from "../metrics.js";

/** The four System One gates, keyed as in GateConfig, in status order. */
export const GATE_KEYS = ["rules", "prefetch", "valueScore", "recall"] as const;
export type GateKey = (typeof GATE_KEYS)[number];

/** Each gate's name in status lines and recorded failures. */
export const GATE_LABEL: Readonly<Record<GateKey, JudgmentRow["gate"]>> = {
  rules: "rules",
  prefetch: "prefetch",
  valueScore: "value-score",
  recall: "recall",
};

/** The purpose each gate's judgments carry: labels the host's usage journal and telemetry. */
export const GATE_PURPOSE: Readonly<Record<GateKey, string>> = {
  rules: "optchat-rules",
  prefetch: "optchat-prefetch",
  valueScore: "optchat-value",
  recall: "optchat-recall",
};

/** Why no gate runs when the judge is the session-model fallback. */
export const INACTIVE_REASON = "no native judge model (judge role resolves to session model)";

/** Outcome counts per gate, besides judge calls and failures. Each is a count of what the gate did. */
export const OUTCOMES: Readonly<Record<GateKey, readonly string[]>> = {
  rules: ["added", "replaced", "removed"],
  prefetch: ["blocks", "bytes"],
  valueScore: ["hints"],
  recall: ["answered", "none", "failed"],
};

/** A gate's judge for one call: a judge, no judge (failure already recorded), or inactive on the session fallback. */
export type Judging = { readonly kind: "judge"; readonly judge: Judge } | { readonly kind: "none" } | { readonly kind: "inactive" };

/** How a gate observes one judgment: before it is sent, on its returned usage, or on its throw. */
export interface GateObserver {
  call(): void;
  done(usage: Usage, ms: number): void;
  failed(): void;
}

/** The judge with the gate's observer wrapped around every judgment, so calls, usage and failures are seen where they happen. */
export function counted(judge: Judge, observe: GateObserver): Judge {
  return {
    label: judge.label,
    async judge<Q extends Questions>(request: JudgmentRequest<Q>, options?: JudgeOptions): Promise<JudgmentResult<Q>> {
      observe.call();
      const started = performance.now();
      try {
        const result = await judge.judge(request, options);
        observe.done(result.usage, performance.now() - started);
        return result;
      } catch (error) {
        observe.failed();
        throw error;
      }
    },
  };
}

/** A gate's accumulating totals before they are written as one immutable {@link JudgmentRow}. */
interface MutableJudgmentRow {
  readonly type: "judgment";
  readonly at: string;
  readonly gate: JudgmentRow["gate"];
  calls: number;
  failures: number;
  input: number;
  output: number;
  reportedUsd: number;
  unknownCost: number;
  ms: number;
}

/** How often a gate's accumulated judge spend becomes one metric row. */
export const JUDGMENT_FLUSH_MS = 60_000;

/**
 * Judge spend per gate, accumulated in memory and written as one `judgment` row per gate per {@link JUDGMENT_FLUSH_MS}
 * (and on every flush the session performs at turn end, shutdown or status). Counts and tokens only: no question, state,
 * answer or model text ever reaches the sink.
 */
export class GateSpend {
  readonly #rows = new Map<GateKey, MutableJudgmentRow>();
  readonly #lastFlush = new Map<GateKey, number>();

  constructor(
    private readonly sink: (row: JudgmentRow) => void,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Records one returned judgment's usage; a result that reported no finite cost is unknown, never $0. */
  done(gate: GateKey, usage: Usage, ms: number): void {
    const row = this.#row(gate);
    row.calls += 1;
    row.input += usage.input;
    row.output += usage.output;
    row.ms += Math.max(0, Math.round(ms));
    if (Number.isFinite(usage.cost.total)) row.reportedUsd += usage.cost.total;
    else row.unknownCost += 1;
    this.#maybeFlush(gate);
  }

  /** A judgment that threw: it may still have been billed, so this is one call with unknown cost and unknown usage. */
  failed(gate: GateKey): void {
    const row = this.#row(gate);
    row.calls += 1;
    row.failures += 1;
    row.unknownCost += 1;
    this.#maybeFlush(gate);
  }

  /** Writes every pending row, or only `gate`'s, and starts a new interval. Best effort: a throwing sink drops the row. */
  flush(gate?: GateKey): void {
    const gates = gate === undefined ? [...this.#rows.keys()] : [gate];
    for (const key of gates) {
      const row = this.#rows.get(key);
      if (!row || row.calls === 0) continue;
      this.#rows.delete(key);
      this.sink({ ...row, at: new Date(this.clock()).toISOString() });
    }
  }

  #row(gate: GateKey): MutableJudgmentRow {
    const existing = this.#rows.get(gate);
    if (existing !== undefined) return existing;
    const row: MutableJudgmentRow = {
      type: "judgment",
      at: "",
      gate: GATE_LABEL[gate],
      calls: 0,
      failures: 0,
      input: 0,
      output: 0,
      reportedUsd: 0,
      unknownCost: 0,
      ms: 0,
    };
    this.#rows.set(gate, row);
    return row;
  }

  #maybeFlush(gate: GateKey): void {
    const now = this.clock();
    const last = this.#lastFlush.get(gate);
    if (last !== undefined && now - last < JUDGMENT_FLUSH_MS) return;
    this.#lastFlush.set(gate, now);
    this.flush(gate);
  }
}

/**
 * Per-gate counts since OptChat started, for `/optchat status` only: in memory, saturating at
 * Number.MAX_SAFE_INTEGER, never in the system prompt, the view or any provider request.
 */
export class GateCounts {
  readonly #counts = new Map<string, number>();

  /** Adds `by` to one count. */
  add(gate: GateKey, what: string, by = 1): void {
    const key = `${gate}.${what}`;
    this.#counts.set(key, Math.min(Number.MAX_SAFE_INTEGER, (this.#counts.get(key) ?? 0) + by));
  }

  /** One status line per gate that is on: judge calls, failures, then its outcomes. */
  lines(gates: GateConfig): string[] {
    const count = (gate: GateKey, what: string): number => this.#counts.get(`${gate}.${what}`) ?? 0;
    return GATE_KEYS.filter((gate) => gates[gate]).map((gate) => {
      const parts = [
        `${count(gate, "calls")} judge calls`,
        `${count(gate, "failures")} failures`,
        ...OUTCOMES[gate].map((what) => `${count(gate, what)} ${what}`),
      ];
      return `${GATE_LABEL[gate]} counts: ${parts.join(", ")}`;
    });
  }
}
