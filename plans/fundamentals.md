# Measure what reaches the model before changing OptChat

Maintain this living plan according to `.agent/PLANS.md`.

## Purpose / Big Picture

Find which old engineering details disappear and whether a different allocation brings them back without increasing the view. Run a local comparison without sending history anywhere. Do not equate available words with correct answers.

## Progress

- [x] (2026-12-31 00:07Z) Identify persisted views, history and comparison scope.
- [x] (2026-12-31 00:10Z) Freeze private inputs and split by history before comparison. The file digest below locks inputs and probe selection.
- [x] (2026-12-31 00:12Z) Implement the allocation controls and text-free telemetry. Fixture tests pass.
- [ ] Compare allocations and measure loss by level. Verify isolation and byte counts.
- [ ] Record outcomes and decide whether to propose a live test.

## Surprises & Discoveries

The checkout has no prior real40 snapshots. The local inventory has 113 view files, including ten histories over 6,800 messages. Do not rebuild or edit existing evals.

## Decision Log

Decision (2026-12-31, maintainer): test static evidence availability first. The previous real retention control was correct on 56/56 trials. A new search test needs room to improve. Use $0 and no provider. Do not change live defaults or scoring for any past experiment.

Decision (2026-12-31, maintainer, before comparing development cases): use exact recovery of all requested source identifiers in their own ranges. Keep queries with words sampled from the answer's neighborhood separate from actual user turns. Exclude the missing canary from positive counts. The canary tests leakage, not abstention. Reserve 22 stores unscored. Positive results on generated cues alone are not grounds for a paid comparison. Require a net gain on real continuation probes as well as cued probes, and more improving than regressing stores on each, before proposing a provider run. This is a screening decision, not a hard gate for shipping.

## Outcomes & Retrospective

In progress. Offline selection is not deployment approval.

## Context and Orientation

From the repository root, use Bun. `src/memory.ts` renders a view: a chronological covering of messages by lines, each with its start, width and summary. Two adjacent aligned lines can have a stored parent of twice their width. `view.json` stores level (base-two logarithm of width) and index. Daily main and tree records store original text and summaries. Use read-only files, never Store.open, because opening a writer can repair or delete data.

## Plan of Work

Milestone 1: add a read-only loader, private corpus freeze and hard lexical probes in `evals/fundamentals/`. Verify that original spans exist, holdout histories are separate and mutations fail closed. Milestone 2: implement policies in `policies.ts`, with the current rendering as control, older summaries plus recent originals, importance, query evidence, and full history only if it fits. Count bytes including framing. Check with fixture tests and compare paired cases. Milestone 3: record per-level loss and results, costs still unknown outside this replay. Require separate approval before a live study.

## Concrete Steps

Run `bun test tests/fundamentals*.test.ts` and `bun run typecheck` at the repository root. Expect passing fixtures and no diagnostics. For a new sample, use a trusted, private local agent root. Supply a new output directory and use the digest printed by freeze. The example audit interval is inclusive at the start and exclusive at the end.

    mkdir -m 700 .verify/fundamentals-v1
    bun evals/fundamentals/freeze.ts ~/.omp/agent .verify/fundamentals-v1/index.json
    bun evals/fundamentals/replay.ts .verify/fundamentals-v1/index.json 6c63b90b88213754e9787da12a938effb252f8ca58e18864ab355c9435fb0d62
    bun evals/fundamentals/window.ts ~/.omp/agent 2026-12-27T13:01:00Z 2026-12-31T00:00:00Z

The existing manifest pins paths, view ranges and file prefixes, not copies of raw chats. The replay checks its digest, loads development stores only and checks each probe set. It must fail if source bytes change. `window.ts` separately aggregates dated metric rows, not necessarily from the same stores. Re-run the replay twice and use `cmp` on redirected outputs. Expect identical counts.

## Validation and Acceptance

Tests must reject invalid views, preserve source boundaries, and never give policies an answer key. Report omissions, comparable pairs, and disagreement by history. Use text-free aggregates. Do not make end-to-end quality or cost claims.

## Idempotence and Recovery

Use only new private directories outside Git or under ignored `.verify/`. Do not overwrite existing snapshots. If a freeze fails, start a new one. No changes to store contents or credentials.

## Artifacts and Notes

Base: v0.19.5. Keep raw logs, paths and private questions out of public artifacts.

## Interfaces and Dependencies

`evals/fundamentals/types.ts` defines History (messages, view, stored nodes) and Context (pieces, serialized bytes, stable prefix bytes). A piece associates text with a contiguous source range. Use Bun and Node built-ins only.

Revision 1: define the offline comparison and constraints before running it.
