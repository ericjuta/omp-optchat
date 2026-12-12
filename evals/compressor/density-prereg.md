# #894 — Source density and the merge instruction

**Offline proposal only. Budget: 0 provider calls, $0.** No chat data, model replies, judges or live runner. No change to shipped behavior or to any existing evaluation. This note does not authorize a live test.

## Hypothesis and candidate

The [headroom experiment](report-20261205-merge-headroom.md) gained 13 first fits, below its target of 15. The blind comparison favored the baseline 31–24 with 5 ties. Names, paths and directives were among the losses. Do not lower the target again. Instead, test whether replacing the approximate word count with a source-specific editing instruction reduces retries **without sacrificing those details**.

[Baseline](../../src/memory.ts) at `99c6a87931f8c95da66b4205f178c04943453945` (0.17.1): `Memory.build` checks the original joined source for free storage. For a merge that needs compression, it flattens each child and joins them with one LF. `summarizeLong` supplies the task, ruler and input. `compact` handles acceptance and retries. The [guide](../../src/prompts.ts) already prioritizes user instructions, exact literals and attribution.

[Candidate](density.ts): `adaptiveMergeInstruction` accepts an existing request. Only the line `(about 70 words), the length of this ruler:` can change. The full 512-byte limit, ruler, range, input, context, system prompt, parser, five-attempt policy, feedback and fallback stay fixed. Reuse the same lead on retries. Leaves, partials, other limits and unrecognized envelopes pass through. Nothing routes requests to this helper in production.

`mergeDensity` measures the flattened source, including speaker tags and the LF, not the task or chat. Let **B** be its UTF-8 bytes, **U** the bytes of non-ASCII characters and **I** the bytes in distinct case-sensitive literal-like spans. Count a repeated spelling once for I. The scan recognizes letters, marks, numbers, `_./\\#-`, strips a final period and requires a letter or number plus a number, underscore, slash, backslash, dot, leading `--` or ASCII camel-case transition. U and I may overlap.

Apply these rules in order. Cutoffs are hypotheses, not fitted parameters or new production thresholds.

| Condition | Mode | Treatment |
| --- | --- | --- |
| B ≤ 512 | free | No change. Normally no request exists. |
| U ≥ B/4 and I ≥ B/4 | mixed | Count bytes and preserve exact literals and directives. |
| U ≥ B/4 | unicode | Count UTF-8 bytes. Shorten surrounding prose first. |
| I ≥ B/4 | identifiers | Reserve space for literals and directives. |
| B ≥ 896 (1.75 × limit) | long | Combine repetition before dropping distinct information. |
| Otherwise | ordinary | Unchanged control. |

The one-quarter rule flags a substantial share of the input. The length rule isolates two nearly full children. The lead is fixed per mode, never a source excerpt, new ID, inferred fact or smaller byte target.

## Offline observations

From the repository root:

```sh
bun evals/compressor/density-examples.ts
bun test tests/compressor-density.test.ts
```

The [synthetic preview](density-examples.ts) takes no input. Observed routing:

| Example | B | U | I | Mode |
| --- | ---: | ---: | ---: | --- |
| short | 34 | 0 | 0 | free |
| prose | 623 | 0 | 0 | ordinary |
| full children | 989 | 0 | 0 | long |
| multilingual | 653 | 245 | 0 | unicode |
| code | 544 | 0 | 139 | identifiers |
| both | 553 | 147 | 139 | mixed |
| one repeated path | 640 | 0 | 22 | ordinary |

The [tests](../../tests/compressor-density.test.ts) also reconstruct requests in memory with synthetic children and scripted 513- then 512-byte replies. They check byte boundaries, routing, the single-line diff and unchanged retries. These replies test mechanics, **not** how a model responds. The control with a repeated path is longer than the code example but does not trigger the identifier lead.

## Preregistration for a separately approved paired test

**Not run.** Freeze this protocol before collecting any replies. Candidate SHA-256: `e340454a4f4b2c4aea60d2aa7a0a00c6c5724c26e372945c6bdf3081de050b9b` (`density.ts`). A different rule, threshold, corpus design or model after inspection requires a new preregistration, not a rerun of misses.

1. **Freeze inputs.** Use 60 new independent synthetic two-child merges, 12 per non-free mode. Exclude these examples, historical runs, real data, leaves, stand-ins and paged tasks. Each child fits 512 bytes, the pair exceeds it. Include corrections, negation, tool failures, non-ASCII names and confusable identifiers. Before any calls, publish the ordered manifest digest, mode counts, per-task probes and answers, baseline and candidate revisions, harness hash, resolved model versions, sampling settings, host prefix, tool/cache configuration and unchanged rubric hash. Check the wire diff offline. The only allowed difference is the lead. Record its added bytes.
2. **Pair and repeat.** Replay the identical children and context through the baseline loop in both arms. Use the same pinned compressor, no cross-arm history and two independent repetitions per task. Shuffle with seed 894, alternate which arm runs first and reverse that order on repetition two. Pair by task and repetition. The 12 ordinary tasks are identical-request A/A controls. Report their variability separately, never as evidence of benefit. A wire mismatch there invalidates the run.
3. **Cap and stop.** Proposed ceilings: 600 compressor calls per arm (60 × 2 × 5), 480 judge calls total (120 pairs × two orders × up to two attempts). Count every attempt, failure and fallback. Require separate explicit approval of those limits, routes and a dollar cap before starting. Stop before exceeding any cap. Unknown cost stays unknown, never $0. No unmetered rerolls or selective replacements. Missing, duplicate or invalid pairs, exhausted budget, provider errors, unresolved provenance or drift make the experiment inconclusive.
4. **Keep one record per pair.** Save attempt sizes, retry causes, timings, call counts, cost provenance, final stored lines, failures, blind verdicts and probe grades from the **same** passes in a private run directory. Report aggregates by mode and repetition and pooled across changed modes. Do not regenerate lines for grading. The existing size-only `length.ts` cannot supply this evidence by itself. A separate reviewed harness is still needed.

### Decision rule — all checks required

- **First fit and calls.** Count only first replies accepted by `compact`, not merely replies ≤512 bytes. On the 48 changed tasks require more first fits and fewer total compressor calls in **each** repetition. Compare the two arms' counts of first fits per task across both repetitions. Require a two-sided exact sign test p < 0.05 on non-tied tasks in the favorable direction. Report wins, losses, ties, overage distribution and denominators. Repetitions are not independent tasks.
- **Blind quality.** Use the unchanged [pairwise rubric](judge.ts), same guide, common baseline task and actual stored lines, with a pinned compatible chat judge. Hide arm and mode. Present both A/B orders, undo the swaps, and record ties and disagreements. Require candidate wins ≥ losses overall and in each changed mode in each order. An invalid verdict is not a tie. No preference for shorter lines alone.
- **Retention, independent of preference.** Before generation, specify for each pair an exact literal probe and a directive or outcome probe, one from each child. Include exact UTF-8 spelling, path, flag, number or error as applicable, plus expected actor, polarity and completion status. Two blinded readers answer the same probes from each stored line alone. Require byte-exact literals and correct meaning and attribution. A third blinded reader resolves disputes. Report retained/lost/gained/neither for each probe class and mode. Require **zero baseline-correct → candidate-wrong transitions** on changed pairs. A gain elsewhere cannot cancel a lost directive. New invented claims, false speakers or reversed outcomes fail.
- **No other regression.** For changed modes require zero candidate stored overs, no additional paired refusals, forbidden heads, reserved markers or other hard failures, and no increase per mode in total calls, first misses or retry misses. Report retry misses / retry calls (no retries means no misses). Require the pooled fraction not to rise when both denominators are positive. Require median stored bytes ≥90% of baseline in each changed mode. Report latency and total input/output bytes including retries, not just call savings. Unknown spend cannot support a savings claim.

Any failed check rejects the candidate. A complete pass warrants further review only, not adoption. Existing gates still apply unchanged.

## Limits

Byte load is not information content. Repetitive non-ASCII prose can trigger the Unicode rule. The literal scan misses plain names, can count boilerplate and ignores the meaning of repeated or corrected values. Flattening can shrink CRLFs, so the `free` label never overrides the real storage decision. Fixed leads add input bytes and may bias which facts survive. The small balanced sample cannot estimate traffic prevalence or rule out model, order or judge effects. Single-merge probe retention is not downstream recall across a tree or a long conversation. No live quality, retention, latency, cost or retry benefit is established.
