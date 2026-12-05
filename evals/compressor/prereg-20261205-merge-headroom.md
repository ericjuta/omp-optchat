# Pre-registration: merge-node headroom (2026-12-05)

Written before any candidate reply is seen. Baselines are the 60 real merge nodes of
`evals/compressor/runs/length-20261126` (seed 20261126, source rev `7c45f9a`), replayed by
`evals/compressor/length.ts` through the production `Memory` retry loop.

## Why

On 0.16.9 the first merge reply was over the 512-byte limit for 4,495 of 16,398 merge nodes (27.4%).
The misses are small: on the 60-node sample the excess was 27 bytes at the median, 74 at most. Each miss
costs a second provider call, 91% of all retry calls, and 14.9% of compressor input tokens. A model
aiming 32 bytes lower should fit more often without changing what OptChat accepts, because the fit test
still uses the 512-byte limit.

## What changes (candidate)

Merge compactions only. `Memory.summarizeLong` asks for a line of at most `nodeBytes - 32` bytes and says
why. Acceptance, retries, feedback, the leaf instruction and the parser are unchanged. Leaves are
untouched: their first-miss rate is 4%.

## Budget

Calls, not dollars: the compressor is the `@smol` role (codex-lb terra), which may report no cost. The
cap is 300 compressor calls per arm, the same cap as `length-20261126`. One sample per arm; no second
sample on a miss. Judge calls for the blind quality read are capped at 120.

## Adoption rule (all must hold)

1. **First-attempt fit rises.** At least 15 more of the 60 tasks fit on the first attempt than at the
   `485c864` baseline (which fitted 42 of 60 on `7c45f9a`; the candidate is compared on the same tasks).
2. **Retry tail does not regress.** Retry misses / retry calls ≤ 25% (baseline on this sample: 15/33).
3. **No stored overs.** Stored lines over 512 bytes: 0 (baseline 2).
4. **Content is not bought with length.** Median stored bytes ≥ 90% of the baseline median (474 → ≥ 427).
5. **Quality is not worse.** Blind pairwise read by the `@judge` role over the same tasks: candidate
   worse ≤ candidate better, ties and invalid excluded, on the frozen rubric in `evals/compressor/judge.ts`.

Anything else is a rejection, and the candidate is not landed.

## Reading the result

- One sample per arm, so a small difference is noise; the rule asks for a large first-fit gain and a
  non-regression elsewhere.
- Both arms run on the same 60 tasks, same model and same host prefix; only the requested byte target
  differs.
- Reply text stays in the gitignored run directory. The report records sizes, counts and verdicts only.

## Amendment 1 (2026-12-05, before any quality line was judged)

The first pass kept only reply sizes, so condition 5 could not be read from it. A second pass on the
same 60 tasks and the same two revisions now records each task's stored line in a gitignored side file
(`length-<arm>.text.jsonl`) purely so the blind judge can read it. The numeric conditions 1–4 stay as
measured by the first pass; the second pass does not replace them, and its sizes are not used. Both
passes together stay under the 300-call cap per arm (first pass: 88 calls baseline, 72 candidate).
Judge calls for the blind read are capped at 120.
