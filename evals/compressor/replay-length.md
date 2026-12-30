# Length-retry replay (2026-12-30)

**Recommendation: ship no prompt change.** The one recorded byte-target sentence ("aim for at most 384 bytes, never exceed 512") lowers the retry rate, but its lines keep less of the input. Accepting 544 bytes, as `Memory` already does, removes more retries than the sentence did, and retention does not fall.

This is a replay of saved replies. It made no model call and cost $0. It does not test any new wording.

## Commands

    R=evals/compressor/runs
    bun evals/compressor/replay-length.ts --run $R/merge-20261023-jev --limit 512,544
    bun evals/compressor/replay-length.ts --run $R/ab-20261021 --run $R/ab-20261022 --limit 512,544

Add `--json` for the full numbers. Two runs gave identical bytes, and so did a run in a network namespace with no interfaces (`unshare -rn`). The run directories are private and gitignored; the output has sizes, counts and task ids only.

## How to read the numbers

- **Limit** is the size at which a reply is accepted. All three runs asked for 512 bytes and accepted 512. The replay stops each chain at the first reply that fits the limit and has no other defect.
- **Retry rate** is the share of chains that needed at least one retry.
- **Retention** is the share of the input's distinct numbers, identifiers and words that appear verbatim in the line. It is a lexical proxy, not semantic quality.
- **Sign p** is a two-sided exact sign test over tasks. The two repetitions of a merge task are averaged first.

## Merge prompt: baseline against the byte-target sentence

`merge-20261023-jev`: 12 merge tasks, 2 repetitions, 24 pairs, 60 replies, Claude Sonnet 5.5.

| arm | limit | first fit | retry rate | retry calls | attempts | final fit | mean final bytes |
|---|---|---|---|---|---|---|---|
| baseline | 512 | 18/24 (75.0%) | 6/24 (25.0%) | 6 | 30 | 24/24 | 471.9 |
| candidate | 512 | 20/24 (83.3%) | 4/24 (16.7%) | 6 | 30 | 24/24 | 431.8 |
| baseline | 544 | 21/24 (87.5%) | 3/24 (12.5%) | 3 | 27 | 24/24 | 475.0 |
| candidate | 544 | 22/24 (91.7%) | 2/24 (8.3%) | 2 | 26 | 24/24 | 437.3 |

No reply in either arm had a refusal, a forbidden head, a false user tag or a stand-in marker.

| retention | facts | words | all |
|---|---|---|---|
| baseline, first reply | 76.2% | 64.4% | 68.1% |
| candidate, first reply | 72.6% | 57.1% | 62.9% |
| baseline, final at 512 | 74.4% | 63.8% | 67.0% |
| candidate, final at 512 | 71.4% | 56.2% | 61.9% |
| baseline, final at 544 | 74.5% | 64.0% | 67.2% |
| candidate, final at 544 | 71.7% | 56.9% | 62.6% |

Paired difference, candidate minus baseline:

| measure | mean | tasks higher / lower / tied | sign p |
|---|---|---|---|
| first reply bytes | -42.3 | 2 / 10 / 0 | 0.039 |
| retry rate at 512 | -8.3 points | 1 / 3 / 8 | 0.625 |
| final retention at 512, facts | -3.0 points | 2 / 6 / 4 | 0.289 |
| final retention at 512, all | -5.1 points | 1 / 11 / 0 | 0.006 |
| retry rate at 544 | -4.2 points | 0 / 1 / 11 | 1.000 |
| final retention at 544, facts | -2.8 points | 3 / 6 / 3 | 0.508 |
| final retention at 544, all | -4.6 points | 2 / 10 / 0 | 0.039 |

- **At 512** the candidate fits on 4 pairs where the baseline missed, and misses on 2 where the baseline fitted. The retry rate falls, but the number of retry calls does not: 6 in both arms, because two candidate chains needed two retries each.
- **At 544** the gain is one pair out of 24, and one retry call.
- **Verdict at both limits:** cuts the retry rate, yes; keeps retention, no; adds no guard, yes. It does not pass.

The run's own blind judge points the same way. It scored the candidate 0.0625 lower (0.104 against 0.167, 95% interval -0.167 to 0), and that run rejected the change.

## What a retry costs in content

Same chains, retention of all tokens in the first reply and in the line kept after the retries, at 512:

| run, arm | retried chains | first reply | final line |
|---|---|---|---|
| merge, baseline | 6 | 67.6% | 63.2% |
| merge, candidate | 4 | 65.2% | 59.1% |
| ab-20261021, C | 12 | 64.7% | 58.4% |
| ab-20261021, H | 9 | 59.9% | 53.8% |
| ab-20261022, C | 13 | 60.1% | 52.4% |
| ab-20261022, H | 7 | 67.2% | 61.3% |

In all six groups the final line held 4 to 8 points less than the first reply. One retried H chain in each ab run retried for a forbidden head, not for length. Accepting replies of 513 to 544 bytes avoids those retries: mean final retention over all chains is 0.1 to 0.8 points higher at 544 than at 512 in every arm.

## System-prompt runs: first replies over the limit

`ab-20261021` and `ab-20261022` have 40 tasks each (20 leaves, 20 merges), one completion per arm, Claude Sonnet 5.5. **Their arms differ in the system prompt, not in a byte target**: H is the host's shared prefix, C is a compressor-only prompt. They show how far first replies miss. They say nothing about byte-target wording.

| run | arm | limit | first fit | retry rate | retry calls | final fit |
|---|---|---|---|---|---|---|
| ab-20261021 | C | 512 | 28/40 (70.0%) | 12/40 (30.0%) | 15 | 40/40 |
| ab-20261021 | C | 544 | 34/40 (85.0%) | 7/40 (17.5%) | 7 | 40/40 |
| ab-20261021 | H | 512 | 32/40 (80.0%) | 9/40 (22.5%) | 9 | 40/40 |
| ab-20261021 | H | 544 | 36/40 (90.0%) | 6/40 (15.0%) | 6 | 40/40 |
| ab-20261022 | C | 512 | 27/40 (67.5%) | 13/40 (32.5%) | 21 | 39/40 |
| ab-20261022 | C | 544 | 31/40 (77.5%) | 9/40 (22.5%) | 13 | 40/40 |
| ab-20261022 | H | 512 | 34/40 (85.0%) | 7/40 (17.5%) | 7 | 40/40 |
| ab-20261022 | H | 544 | 36/40 (90.0%) | 5/40 (12.5%) | 5 | 40/40 |

First replies over 512 bytes, in bytes:

| run | arm | sizes |
|---|---|---|
| ab-20261021 | C | 518, 527, 529, 537, 539, 541, 546, 574, 577, 592, 599, 679 |
| ab-20261021 | H | 515, 523, 532, 534, 547, 566, 572, 602 |
| ab-20261022 | C | 515, 516, 532, 537, 550, 562, 572, 583, 584, 606, 611, 625, 758 |
| ab-20261022 | H | 528, 531, 546, 550, 555, 587 |

- **Guards on first replies:** one false user tag in each arm of each run; two forbidden heads for H in `ab-20261021` and one in `ab-20261022`.
- **Guards on final lines:** a false user tag in both arms of `ab-20261021`, whose code did not retry for it, and in C of `ab-20261022`. That last flag describes the model's reply; the code cut the tag from the stored line.
- **Retries at 544:** in three of these chains a reply fits but has a false user tag. The replay counts a retry there, as today's `Memory` would make one.

## How much is left for a prompt to fix

Across the three runs, 49 of 208 first replies were over 512 bytes and 28 were over 544.

The compressor measured more recently, `codex-lb/gpt-6.1-terra`, leaves less. Four saved runs over the same 60 merge nodes have sizes but no reply text, so retention cannot be replayed for them. Together, 78 of 240 first replies were over 512 bytes (32.5%) and 21 were over 544 (8.8%):

    jq -s '[length, (map(select(.bytes[0] > 512)) | length), (map(select(.bytes[0] > 544)) | length)]' \
      $R/length-20261126/length-{base,cand}.jsonl $R/length-20261205/length-lat-016{8,9}.jsonl

The closest test of a lower target on that model is `report-20261205-merge-headroom.md`. It asked for 480 bytes and accepted 512. First replies over the limit fell from 20 to 7 of 60, but the blind judge preferred the baseline line on 31 tasks and the candidate on 24, and the change was rejected.

## Limitations

- **Not a test of new wording.** No saved run asks for 480 or 512 bytes while accepting 544. The effect of such a prompt is unknown.
- **Retention is lexical.** It counts exact tokens, all with equal weight. A paraphrase counts as a loss, and a wrong claim made of the right words counts as kept. A shorter line scores lower almost by construction.
- **Small sample.** The merge comparison has 12 tasks. Its retry differences could easily be chance (p = 0.625 and 1.000). The p values are not corrected for the number of measures.
- **Older model and code.** These replies come from Sonnet 5.5 and October's `Memory`, with earlier retry feedback. Replies after the first may differ today.
- **544 is a replay, not a run.** The first request asked for 512 bytes then, as it does now, so stopping earlier in a saved chain is sound. For a limit under 512 the script reports chains as `unresolved` instead of guessing.
- **Guards are as recorded.** None in 48 merge chains does not rule out a rare one.

## Recommendation

1. Keep the current merge prompt: ask for 512 bytes, accept 544.
2. Do not ship the 384-byte sentence. It fails on retention at both limits.
3. Test another byte target only if the remaining misses over 544 bytes are worth a paid run. That run needs its own pre-registration, the production model, 544-byte acceptance in both arms, saved replies, and a blind quality read beside this proxy.
