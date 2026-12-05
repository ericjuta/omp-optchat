# Merge headroom, result (2026-12-05)

Pre-registration: `prereg-20261205-merge-headroom.md`. **Verdict: rejected by condition 5.** The
first four conditions pass; the blind quality read prefers the baseline line directionally. The
candidate is not landed.

## What ran

The same 60 real merge nodes as `length-20261126`, through the production `Memory` retry loop,
`codex-lb/gpt-6.1-terra`, 300-call cap per arm. Baseline `485c864` (0.16.9's compressor); candidate
`84650e3`, which asks merges for `nodeBytes - 32` bytes and leaves leaves, acceptance, retries and the
parser unchanged. All 60 tasks completed on both arms after retrying 14 and 9 tasks that hit the
load balancer's intermittent `Invalid response status`.

| | baseline | candidate |
|---|---|---|
| First replies over 512 B | 20 of 60 | 7 of 60 |
| Compressor calls | 88 | 72 |
| Retry misses / retries | 6 / 28 (21.4%) | 2 / 12 (16.7%) |
| Stored lines over 512 B | 0 | 0 |
| Median stored bytes | 478 | 464 |

Paired, all 60 tasks: 14 tasks used fewer calls with the candidate, 1 used more, 45 were equal
(sign test p = 0.001). First-fit gained on 13 tasks and lost on none (p = 0.0002).

## Condition check

1. **First-attempt fit rises by at least 15.** Failed: it rose by 13 (40 → 53). The threshold was not met.
2. **Retry misses / retries ≤ 25%.** Passed: 16.7%.
3. **No stored overs.** Passed: 0 on both arms.
4. **Median stored bytes ≥ 90% of baseline.** Passed: 464 is 97.1% of 478.
5. **Quality is not worse.** Failed: the blind judge preferred the baseline on 31 tasks, the candidate on
   24, and tied 5 (sign test p = 0.419, so the difference is not distinguishable from noise, but the rule
   is directional).

Condition 1 and condition 5 both fail. Rejected.

## Why condition 1 failed

The preregistration predicted 15 or more from a frozen sample in which 32 bytes of headroom should have
fitted 90% of replies. Terra's first replies are variable: the same tasks drew 20 first misses here
against 18 in `length-20261126`, and the candidate's seven misses were longer than the margin could
cover (median excess over the full limit 10 bytes, p90 57). A larger margin would shorten the stored
line, so it trades directly against condition 4.

## What the blind read saw

The judge was the `@judge` role (Claude Opus 5.5 through Anthropic), 60 calls, $0.73 reported, one call
per task with a seeded A/B order. It read each task statement as production wrote it (the 512-byte
instruction) plus the two stored lines, in the frozen rubric of `evals/compressor/judge.ts`. The
candidate's lines are a median 14 bytes shorter, and the judge favored the baseline where that cost a
kept name, path or directive.

## Method notes and limits

- One sample per arm, one model, 60 nodes. A second pass re-ran both arms with `--keep-text` to record
  the stored lines for the blind read (amendment 1); its sizes are not used and both passes stay under
  the 300-call cap (baseline 88 + ~90, candidate 72 + ~72).
- The provider route reported no cost, so real spend is unknown; calls are what the cap bounds.
- The numeric rows stay in the gitignored `runs/length-20261205` (sizes and counts only). The second
  pass's stored lines and its per-task verdicts lived in a throwaway checkout that was removed after
  the read; only the tally above (31 baseline, 24 candidate, 5 ties) survives. That is enough to apply
  the rule and not enough to re-adjudicate a single pair.

## What this closes and what it opens

The retry tail that `0.16.9` addressed is now 16.7% of a 72-call run; the head (7 first misses with the
candidate) is where the remaining waste is. Asking for headroom is the wrong lever by these rules,
because it buys fit with content. A next attempt would have to reduce first misses without shortening
the line, for example by trimming only the input, and it would need its own pre-registration.
