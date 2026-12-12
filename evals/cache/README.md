# #944 — Can compaction preserve a cache prefix without losing facts?

**Offline only. Budget: 0 provider calls, $0. Decision: keep the baseline.** The candidate leaves more of the rendered prefix unchanged on this fixture, but drops facts still visible in the baseline. This is not evidence of provider hits, savings or answer quality. Nothing here enables a policy or changes an existing eval.

From the repository root:

```sh
bun evals/cache/policy.ts
bun test tests/cache-policy.test.ts
```

The [replay](policy.ts) prints JSON to stdout. It takes no external input and uses no chat, store, credentials, network, model or judge. The [tests](../../tests/cache-policy.test.ts) repeat the paired replay, check the byte and coverage invariants and independently recount facts from flattened text.

## What differs

Both arms append the same 128 synthetic records, one per turn. Each has a unique UTF-8 path, a prohibition or failed check, and repetitive detail. A leaf fits 512 bytes. Parents join children with LF, verbatim up to 512 bytes. Above that limit, a deterministic substitute drops the repetitive detail and keeps whole fact lines in order until the next one would exceed 512 bytes. It favors earlier facts. Both arms get the same text for the same range.

- **Baseline.** Model the main-view append path in [Memory.commit and coarsen](../../src/memory.ts) with all parents ready. Start a batch strictly above 8,192 node-text bytes. Merge aligned equal-width siblings to 4,096 bytes. Pick the largest age since the pair's last record divided by child width, breaking ties leftmost. If no pair remains, carry the pending batch to the next append. Render labels and tags separately from this budget.
- **Cache-aware.** If the normal batch would change the previous view's first four lines, try the same merges on a separate copy, excluding those four lines and the newest four records. Accept the trial only if it reaches the **same** half-budget target. Otherwise use the complete normal result, not a partial trial. This can move compression into the middle of the history. A fallback starts from this arm's own history, not the other arm's view.

The small budget forces repeated compactions. This is not a host replay: it omits scheduling, missing parents, background commits, long leaves, tools, and real summarization. It does not change prompt construction or cache markers.

## Offline observations

| 128 turns | Baseline | Cache-aware |
| --- | ---: | ---: |
| Merge turns / published sibling merges | 8 / 107 | 8 / 105 |
| Protected batches / trial fallbacks | 0 / 0 | 2 / 6 |
| Turns over budget / still pending | 0 / 0 | 0 / 0 |
| Sum of node-text bytes | 715,903 | 719,433 |
| Previous rendered bytes, 127 transitions | 724,215 | 726,872 |
| Common prefix bytes | 661,066 | 666,543 |
| Common prefix through whole four-line blocks | 595,772 | 601,298 |

For each adjacent pair of `<chat>` views, compare UTF-8 bytes from the start. Also round the match down to the end of the last complete four-line block, or zero. This mirrors the cut positions in [cache.ts](../../src/cache.ts), **not** which prefix a provider stored or served. A longer view can inflate the raw count. Compare the sum through whole blocks divided by the sum of previous rendered bytes, excluding the cold first turn. Host prefix changes, encoding, marker placement, minimum sizes, expiry and cache lookup are outside this proxy.

Score every fact available so far on every turn. A fact must appear as an exact source line in a visible node. Loss means present only in the baseline; gain means present only in the candidate.

| Probe | Both | Lost | Gained | Neither |
| --- | ---: | ---: | ---: | ---: |
| Literal line | 5,786 | 311 | 0 | 2,159 |
| Directive or outcome line | 5,552 | 344 | 0 | 2,360 |

Each row has 8,256 fact-turn pairs, **not** 8,256 independent questions. Repeated absences count repeatedly. An absent line is not a deleted record or a wrong answer. The screen blocks a proposal on any lost pair, unmet budget or target, no protected batch, or no increase in whole-block prefix share. Gains cannot offset losses. These are exploratory checks, not changes to any shipped threshold. Even an empty `blockers` list only warrants designing a separate test.

## Proposed adoption protocol — not run or authorized

Apply this to a future candidate that clears the offline screen. Do not advance this one. Freeze a new preregistration before collecting replies; a change to the design, thresholds or corpus requires a new registration. Existing quality and retention gates still apply unchanged.

1. **Freeze pairs.** Use 12 new independent synthetic chats, four each with no pressure, one batch and repeated batches at the shipped view budget. Exclude this fixture. Preflight the intended strata and freeze the ordered records, checkpoints, probes, answers and manifest digest. Include early, middle and recent facts, corrections, confusable UTF-8 paths, negation, actor changes and failed tools. Fix revisions, host, models, sampling, tool and gate settings, budgets, cache route, lifetime and timing. Verify that only the merge selection differs. No-pressure views must be byte-identical.
2. **Repeat without leakage.** Replay identical inputs and probes in both arms twice. Balance arm order across chats and reverse it on repetition two. Isolate histories and cache namespaces, start each chat cold, then preserve its own warm sequence. Use independent checkpoint copies for probes so answers cannot alter later history. Keep every pair keyed by chat, checkpoint, probe and repetition. Report controls separately and never count repetitions as independent chats.
3. **Bound the run.** Before any calls, obtain separate approval for the routes and worst-case call and dollar caps, including compressor retries, tools, judges and failures. Until then the cap is zero. Reserve before each call and stop before exceeding any cap. Unknown spend stays unknown. Missing, duplicate or invalid pairs, drift, provider failures, unknown provenance, unobserved spend or a stopped run mean **inconclusive; no adoption**. No selective reruns. Keep raw artifacts private and publish aggregate counts.
4. **Grade the same answers twice blind.** Two independent reviewers see the question, frozen evidence and anonymized answers, with A/B order reversed. Grade correctness, relevance, unsupported claims, citations, actor, polarity and completion status. A third blinded reviewer adjudicates disagreements. Report wins, ties, losses and disagreements by stratum and repetition. Require wins at least equal to losses in each pressure stratum and repetition, no new misleading or fabricated claims, and no new refusals or hard failures.
5. **Require paired retention independently.** At each checkpoint ask identical exact-literal and directive/outcome probes with the same memory tools. Require byte-exact literals and correct meaning, attribution and status. Report both-correct, baseline-only, candidate-only and neither by probe class, fact age, stratum and repetition. Retention is both-correct divided by baseline-correct; a zero denominator is unresolved. Require **zero baseline-correct → candidate-wrong transitions**. Aggregate gains never excuse a lost instruction.
6. **Verify actual cache use and total cost.** Check encoded requests and provider receipts, not just markers. Separate cold starts, warm turn starts and continuations. For warm starts use summed cache reads divided by summed prompt usage (uncached input + cache reads + cache writes, normalized once per route). Report writes, input/output bytes, compressor and tool calls, retries, latency and all-in spend per successful turn including failed attempts. Require higher warm read share and lower all-in spend per successful turn in each pressure stratum in both repetitions, no additional over-budget views and no reduction in successful turns. Report paired chat deltas, not just pooled totals.

Reject on any failed gate. A complete pass permits review only, not a default change. A small synthetic sample cannot establish equivalence on long, real conversations.
