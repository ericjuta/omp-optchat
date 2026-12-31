# Can we remove value scoring without losing correct, supported answers?

**Proposed pilot only. $0 approved.** No live calls, history export or default change. Leave all 22 reserve histories unscored.

## What the source establishes

The [mixed-version audit](report.md#separate-operating-audit) attributes 8,610 of 9,123 judge calls and $2.53 of $3.19 in reported judge cost to value scoring. The 38 failures count in both calls and unknown costs (38), not as extra calls or $0. Batches include cache hits. They cannot identify which leaf received a hint or how long a user waited ([metrics](../../src/metrics.ts#L138-L159), [GateSpend](../../src/system1/gates.ts#L79-L125)). **This is not a savings estimate.**

By [default](../../src/config.ts#L6-L24), only new leaves over 512 UTF-8 bytes including `kind: ` request a hint. The judge sees the first 24,000 bytes at most. A fixed phrase conveys label and importance to the compressor. Verbatim leaves and merges never ask. Failure or timeout (2 s) means no hint ([memory](../../src/memory.ts#L1495-L1514), [instruction](../../src/memory.ts#L1582-L1625), [valueHint](../../src/system1/value.ts#L5-L59)).

**Rebuild both arms.** Memory skips existing nodes and merges child text. Toggling at question time cannot undo earlier hints. The [retention runner](../retention/real-run.ts#L13-L44) copies built stores and disables several features.

The [offline merge test](../../tests/fundamentals-merge.test.ts) rebuilt identical synthetic inputs with separate hosts. A scripted high-importance decision changed a leaf and its rendered parent. The merge received different child text, not a direct hint. A high-importance finding did not trigger the scripted decision path. Disabling scoring eliminated value questions while the rule judge still ran. This checks wiring with small nodes and a fake compressor, not the real benefit of a label. A live harness must preserve this contrast and account for all provider requests before it can test quality or cost.

## Paired screen, conditional on approval

1. Freeze raw histories from ten new projects, one cutoff each. Independently verify two questions per history: a decision or next action requiring a long record, and a conflict or missing answer. Lock evidence ranges, superseded answers and abstention criteria before generation. Keep labels and later messages out of both arms.
2. **A:** production defaults. **B:** add only `--no-optchat-value-score` ([flags](../../src/config.ts#L224-L239), [wiring](../../src/index.ts#L884-L894)). Pin versions, models, prompts, replay timing, 512-byte nodes, 128,000-byte view, retries and tools. Keep rules, prefetch, recall and Clairic on. Require an active [host judge](../../src/index.ts#L2680-L2696).
3. Randomize the first arm per project, then reverse order for a second independent rebuild. Replay identical records chronologically into empty isolated stores with separate [judge caches](../../src/system1/judge.ts#L26-L40). Ask each question on a separate copy of its arm’s rebuild (40 answer pairs). Let downstream summaries, views and tool use differ.

## Measure and stop

- Two reviewers blind to arm and cost score **correct with source support** or justified abstention as success. Resolve disagreements blind. Failures score zero. Flag invented or superseded answers as misleading. Keep hint timeouts in A. Report paired wins/ties/losses and differences by project, not 40 independent observations.
- Count each build once plus both probes. Reconcile reported USD and unknowns across all gates, compressor (including merges and retries), extraction and main calls without double counting. Report eligible leaves, hints actually inserted, failures, cache reads/writes, build time and median/p95 user wait separately. Publish aggregates only.
- Require fresh privacy, corpus, scorer and stop-rule approval plus hard call and dollar caps. Reserve both builds and all probes at worst case before each pair. Stop on insufficient reserve, unknown cost or route, leakage, zero hints in an A build or any value call in B. Incomplete runs are inconclusive. No extra trials.
- Advance B only to independent confirmation if it loses no net supported answers, adds no misleading answers, does not increase p95 wait and reduces total reported cost by at least 10%. Otherwise retain A. A pilot tie cannot establish equivalence.
