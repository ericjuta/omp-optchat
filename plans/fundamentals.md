# Measure what reaches the model before changing OptChat

Maintain this living plan according to `.agent/PLANS.md`.

## Purpose / Big Picture

Find which old engineering details disappear and whether a different allocation brings them back without increasing the view. Run a local comparison without sending history anywhere. Do not equate available words with correct answers.

## Progress

- [x] (2026-12-31 02:10Z) Audit the 65-turn screen against the reconstructed view. Compare source sets, verify displacement and check whether any improvement warrants testing answers.

- [x] (2026-12-31 01:09Z) Test intact identifiers in tied passages, measure the limit of ranking without the identifier, and check synthetic merged-tree wiring. Two runs matched. Typecheck and 47 focused tests passed.
- [x] (2026-12-31 01:13Z) Trace only read-limited calls with the same identity and limits. All five advanced once and stopped at index capacity. Verify the results twice and document the rejection.

- [x] (2026-12-31 00:46Z) Round two: compare first compression and task links twice. Document the proposed gate experiment and six calibration tasks. Reserve histories remain unscored.

- [x] (2026-12-31 00:07Z) Identify persisted views, history and comparison scope.
- [x] (2026-12-31 00:10Z) Freeze private inputs and split by history before comparison. The file digest below locks inputs and probe selection.
- [x] (2026-12-31 00:12Z) Implement the allocation controls and text-free telemetry. Fixture tests pass.
- [x] (2026-12-31 00:15Z) Compare allocations and measure loss by level. Two runs of 9536402 matched.
- [x] (2026-12-31 00:16Z) Test one change to the query on the same 17 continuation cases. Leave the reserve alone.
- [x] (2026-12-31 00:22Z) Correct the historical control and clip matcher after review. Restrict manifest creation and timestamp parsing. Repeat both comparisons. Record the rejection in `evals/fundamentals/report.md`.

## Surprises & Discoveries

The short examples fit entirely in eight passages. On longer invented cases the mix removed one side of an unresolved conflict. On sampled turns, seven of its nine complete latest-record hits were already quoted in their covering view lines. Four keyword hits in the initial 65 calls were not full-record hits.

Five cold calls across panels stopped at the traversal budget, not the time limit. All three partial natural requests still returned a matching passage. No actual user request benefited from an exact tie-break. The answer-supplied arm alone improved. Existing literal search located all 17 answer-supplied records.

The checkout has no prior real40 snapshots. The local inventory has 113 view files, including ten histories over 6,800 messages. Do not rebuild or edit existing evals.

With cues from the answer neighborhood, lexical retrieval found all identifiers on 157/158 probes. With a real next user turn, it found 0/17 versus the prefix control's 1/17. These are different tasks. The real-turn set is too small for a conclusion about usefulness.

Review found that a fixed-width control merged even short histories. Settled byte-based reconstruction changes the real-turn result to 1/16 vs 2/16. One more case exceeds the serialized cap. It does not change the decision.

## Decision Log

Decision (2026-12-31, after comparison): reject the mix and do not start a paid answer test. It lost one reference set and gained none on the longer cases. One additional older quote is not evidence of better decisions. Report missing call context, fallback denominators and one-page eligibility separately. Keep all defaults.

Decision (2026-12-31, maintainer, before the source-set comparison): keep transcripts local. Use the same private development queue, not the old reserve. No new calls to evaluation providers for this check. Eric allowed spend; retain a $30 ceiling for this round, not an obligation to spend. Do not send development chats or treat them as blind cases.

Compare the cold evidence result with a mix: keep the first four passages, then include the last two whole user records and last two whole linked results that fit one page each, then refill from the ranking. Also compare the last eight whole eligible records. Apply the same passage and text byte ceilings, not a claim of equal cost. Fall back to control on incomplete or termless queries. Do not admit marked or linked memory results. Report displaced ranges and distinguish evidence in the approximate view from evidence added by the tool. The private targets are the latest earlier human record with a directive word and the nearest such record followed by at least 128,000 raw bytes. They need not be relevant. Keep short requests and repetitions in the original screen and show the narrower subset separately.

Use the six calibration examples in `evals/fundamentals/tasks.md` as a sanity check. Separately obtain six longer invented cases from two authors without giving them the policy. Check the necessary sources before comparing selections. Count only complete required sets of original records, not generated answers. Reject the mix for live testing if it loses any complete set versus cold evidence, fails to beat both baselines on longer cases, or fails to add older targets beyond the view and control on more histories than it regresses. No retuning on those results. Passing would still require independent reviewed tasks. Test with `bun test tests/fundamentals*.test.ts`, `bun run typecheck` and two matching runs of the new screen.

Decision (2026-12-31, maintainer, after the tie screen): reject promotion. It failed the natural-request criterion and buried a correction on a fixture. Investigate the cold read limit separately without changing ranking or advising automatic retries. Repeat only if the prior call stopped at the read limit. Keep the same reader, identity, request and cutoff. Report progress, final completeness, lost and gained targets and extra reads per panel. Do not combine returned passages across calls. Stop at three total calls, completeness, any other stop cause or no progress. This experiment cannot establish latency or whether a live client would repeat the query.

Decision (2026-12-31, maintainer, before the tie experiment): use the same 37 development histories only. In `evals/fundamentals/ties.ts`, break equal scores in favor of a whole case-sensitive identifier if the question contains exactly one distinct recognized identifier. Leave all other ties chronological. Do not add sources, terms, passages or bytes to the limits. Check the control against cold `gatherEvidence` at each cut, including source offsets. Do not promote incomplete results. Compare with existing `Memory.search` by known identifier as a locator only. It returns snippets, not the same passage budget.

Separate three panels. Use unchanged continuation questions and the previous answer-supplied diagnostic. Separately take up to the four latest eligible user requests per history with one identifier, at least 32 earlier messages and at most 1,000 characters. Select without requiring a match. Count previous availability, intact mentions, paired gains and losses by history, and displaced passages. Count targets in matching chunks before ranking to bound uncued recovery. Test earlier partial matches, stale exact mentions, a displaced correction, unavailable identifiers and false boundaries on invented data. Reject for adoption if natural requests do not improve or if the change hides controlling evidence. Even a positive result needs independent labels. Do not tune on failures, open the reserve, call a provider or change defaults.

Round two (2026-12-31, before replay): $0. Reuse development only. Reject a state index exceeding the matched budget or failing to improve on both the settled control and query ranking on real turns. Even a win is exploratory on this reused sample. Measure identifier gains, losses and displaced summary text in tool results separately. A literal gain cannot justify replacing prose. No live test until independent labels, privacy review and fresh spend approval.

Decision (2026-12-31, maintainer): test static evidence availability first. The previous real retention control was correct on 56/56 trials. A new search test needs room to improve. Use $0 and no provider. Do not change live defaults or scoring for any past experiment.

Decision (2026-12-31, maintainer, before comparing development cases): use exact recovery of all requested source identifiers in their own ranges. Keep queries with words sampled from the answer's neighborhood separate from actual user turns. Exclude the missing canary from positive counts. The canary tests leakage, not abstention. Reserve 22 stores unscored. Positive results on generated cues alone are not grounds for a paid comparison. Require a net gain on real continuation probes as well as cued probes, and more improving than regressing stores on each, before proposing a provider run. This is a screening decision, not a hard gate for shipping.

Decision (2026-12-31, maintainer, after the development screen): test one exploratory change to D on those 17 follow-ups. Append up to 40 terms from the last two user or assistant texts within eight previous messages to the search query only. They cannot include the target occurrence, which must be at least 32 records old. Keep the same ranker and bytes. Reject without a net gain over both A and D. Even a gain here needs a fresh task benchmark, not a default change.

## Outcomes & Retrospective

The tie screen changed 0/19 actual named requests and 0/17 uncued continuations. Supplying the answer gave 16/17 vs 7/17. Literal search already located all 17 known records. The five partial calls came from one history. Repeating them gained no targets. The independent synthetic rebuilds demonstrated that a value hint can affect a parent through a child. No quality or cost conclusion follows. Further work on supported answers needs new project groups, source review and permission. Do not retune these cases.

No candidate passed. Of 184 targeted identifiers in long inputs, only six appeared in the first summary. This is a narrow literal test. It does not show how well a model could continue work with tools. Adding recent dialogue to the search query did not help. Preserve the 22 unscored histories. Before a live comparison, build and review independent task labels by project, including supersession, abstention and multi-source work. No deployment, provider spend or change to the current gates.

## Context and Orientation

From the repository root, use Bun. `src/memory.ts` renders a view: a chronological covering of messages by lines, each with its start, width and summary. Two adjacent aligned lines can have a stored parent of twice their width. `view.json` stores level (base-two logarithm of width) and index. Daily main and tree records store original text and summaries. Use read-only files, never Store.open, because opening a writer can repair or delete data.

## Plan of Work

Milestone 1: add a read-only loader, private corpus freeze and hard lexical probes in `evals/fundamentals/`. Verify that original spans exist, holdout histories are separate and mutations fail closed. Milestone 2: implement policies in `policies.ts`, with the current rendering as control, older summaries plus recent originals, importance, query evidence, and full history only if it fits. Count bytes including framing. Check with fixture tests and compare paired cases. Milestone 3: record per-level loss and results, costs still unknown outside this replay. Require separate approval before a live study.

## Concrete Steps

Run `bun test tests/fundamentals*.test.ts` and `bun run typecheck` at the repository root. Expect passing fixtures and no diagnostics. For a new sample, use a trusted, private local agent root. Supply a new output directory and use the digest printed by freeze. The example audit interval is inclusive at the start and exclusive at the end.

    mkdir -p .verify
    mkdir -m 700 .verify/fundamentals-v1
    bun evals/fundamentals/freeze.ts ~/.omp/agent .verify/fundamentals-v1/index.json
    bun evals/fundamentals/replay.ts .verify/fundamentals-v1/index.json 6c63b90b88213754e9787da12a938effb252f8ca58e18864ab355c9435fb0d62
    bun evals/fundamentals/followup.ts .verify/fundamentals-v1/index.json 6c63b90b88213754e9787da12a938effb252f8ca58e18864ab355c9435fb0d62
    bun evals/fundamentals/window.ts ~/.omp/agent 2026-12-27T13:01:00Z 2026-12-31T00:00:00Z
    bun evals/fundamentals/round2.ts .verify/fundamentals-v1/index.json 6c63b90b88213754e9787da12a938effb252f8ca58e18864ab355c9435fb0d62
    bun evals/fundamentals/ties.ts .verify/fundamentals-v1/index.json 6c63b90b88213754e9787da12a938effb252f8ca58e18864ab355c9435fb0d62

The existing manifest pins paths, view ranges and file prefixes, not copies of raw chats. The replay checks its digest, loads development stores only and checks each probe set. It must fail if source bytes change. `window.ts` separately aggregates dated metric rows, not necessarily from the same stores. Re-run the replay twice and use `cmp` on redirected outputs. Expect identical counts.

## Validation and Acceptance

Tests must reject invalid views, preserve source boundaries, and never give policies an answer key. Report omissions, comparable pairs, and disagreement by history. Use text-free aggregates. Do not make end-to-end quality or cost claims.

## Idempotence and Recovery

Use only new private directories outside Git or under ignored `.verify/`. Do not overwrite existing snapshots. If a freeze fails, start a new one. No changes to store contents or credentials.

## Artifacts and Notes

Base: v0.19.5. Keep raw logs, paths and private questions out of public artifacts.

Validation: 24 focused tests passed and typecheck passed. Two corrected replays and two query follow-ups matched byte for byte. The full unit run timed out before the review changes. Do not count it as a pass.

## Interfaces and Dependencies

`evals/fundamentals/types.ts` defines History (messages, view, stored nodes) and Context (pieces, serialized bytes, stable prefix bytes). A piece associates text with a contiguous source range. Use Bun and Node built-ins only.

Revision 1: define the offline comparison and constraints before running it.

Revision 2: investigate why the cues did not generalize. Specify the one-variable follow-up before seeing its outcome.

Revision 3: correct the historical replay and boundary checks, record the rejected query change, and close the offline screen without using the reserve.

Revision 4: `round2.ts` runs `leafAudit` and `state` on development only. Two identical runs: task links 1/16 vs 2/16 control. Literal retention rose from 15.5% to 49.2% at the expense of 31.9% of original summary bytes. Neither result supports adoption. Typecheck and 36 focused tests passed. See `evals/fundamentals/tasks.md` and `evals/fundamentals/value-plan.md` before designing a new trial. Neither proposal authorizes spend.

### Revision 5 — offline integration preflight

- [x] Rebuild two synthetic chats independently with `bun test tests/fundamentals-e2e.test.ts`. A responsive loopback compressor changes the rendered summary only when it receives the high-importance hint. The disabled arm sends no label questions. Both omit the filename but `chat_search` by known stem and `zoom` recover the original. An absent stem returns no IDs. This checks wiring, not discovery without a cue, merged trees or answer quality. Keep defaults. No real data or paid calls. All 37 fundamentals tests and typecheck passed.

### Revision 6 — cold evidence lookup

- [x] Run `bun evals/fundamentals/source.ts .verify/fundamentals-v1/index.json 6c63b90b88213754e9787da12a938effb252f8ca58e18864ab355c9435fb0d62` twice. Check identical counts, original offsets and passage limits. No new manifests or reserve scoring.
- Development: 0/17 target records from the user turn; post hoc answer-supplied check 7/17. See the report for limitations. No change to defaults. No paid calls.

### Revision 7 — cold lookup attribution

- [x] Extended source.ts with aggregate overlap, duplicate and earlier full-term saturation checks. Two development runs matched; 38 focused tests and typecheck passed. Nine of nine complete answer-supplied misses saturated the passage limit with earlier all-term matches. Six unchanged requests had no target term overlap. See the report for limits. No reserve access, provider calls or production edits.

### Revision 8 — tie-break and read-limit diagnostics

Run `ties.ts` as above. It observes a fresh production evidence query, checks the replayed control, and returns aggregate counts for `turn`, `answerSupplied` and `named`. Compare `control` with `candidate`, subtract `partialHits` for complete-only results, and check `readLimitedStores`. Expect one such history and no change to hits on actual questions. The earlier `source.ts` screen intentionally retains its text-only adapter. See `evals/fundamentals/report.md` for the distinction. `tests/fundamentals-merge.test.ts` checks propagation and the opt-out with scripted rebuilds. One earlier loopback test exceeded Bun's five-second outer deadline during a concurrent replay and passed separately. Allow 15 seconds for two isolated hosts without changing inner deadlines. Final focused checks: 48 tests passed, typecheck clean and two aggregate outputs identical. No provider calls or product changes.

### Revision 9 — recent records versus the sources needed together

From the repository root run:

    bun evals/fundamentals/sets.ts
    bun evals/fundamentals/resume.ts .verify/fundamentals-v1/index.json 6c63b90b88213754e9787da12a938effb252f8ca58e18864ab355c9435fb0d62 ffdc295822e1cae675636cd0c73b3c58099bc4426ad5daa5d49a790c500b917c

`sets.ts` reads only the fictional examples in `tasks.md` and `stress.md`. The third longer case must show no cold omissions and missing record 9 for the mix. `resume.ts` is local only. It checks the original manifest and regenerates the private queue in memory from development histories, verifying the queue digest before printing totals. Order noninitial nonblank user turns by the SHA-256 of `resume-dev-1:store:cut`. Take up to three per history, skipping duplicate prefixes. Hash through the request, but allow only prior evidence. Stop on digest mismatch. Never replace the manifest with a new sample to complete this step.

Two runs matched. Expect 109 selected turns, 65 after filters, 59 complete calls and one older full quote added beyond the view. See `evals/fundamentals/report.md` for denominators and limits. `bun test tests/fundamentals*.test.ts` passed 55 tests and `bun run typecheck` passed. No release or provider evaluation. If future work has independent source-reviewed cases, assess the answer, not just these lexical proxies.
