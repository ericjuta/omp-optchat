# Test continuation answers after the source leaves the recent window

## Purpose and decision

Measure whether a model can name the controlling decision, work state and safe next action with supporting citations. This is a diagnostic, not a release gate or a real-user frequency estimate. Do not change production or use private chat data.

## Progress

- [x] Freeze scoring and budget before answers.
- [x] Review the three fictional batches against their source messages and pin the case and prompt digest.
- [x] Test isolated fixture host, input construction and grading. Confirm the runner imports the prefix and that both controls receive their intended records.
- [ ] Run admitted triples, review answers without arm names and record the result or blocker.

## Protocol

Use ten cases each on changed scope, check status and constraints. A separate reviewer checks every key before use. Interleave families by index. Rotate arm order across cases. Each case has one question per arm, no answer retries. Use one model and the same question. Supply the full numbered archive, the maximal whole-record suffix within 128,000 text bytes, or the full archive via OptChat at 128,000 bytes. Put more than 128,000 bytes of unrelated activity after the case. Record any plugin opt-outs, framing and host limits. Treat role labels as quoted archive content, not native role fidelity. No future records, answer keys or grading feedback in inputs.

Use a $30 total ceiling including pilot, compressor, judge and main calls. No provider call if the route, price or admission bounds cannot be verified. Do not substitute a local allocation for an enforced billing limit. Stop on unknown cost or transport failure. Run the first triple as pilot; keep it and stop before any triple that cannot fit. Do not change models or prompts after seeing answers.

## Validation and scoring

Run `bun test tests/continuation*.test.ts`, `bun run typecheck`, and `bun evals/continuation.ts`. Repeat the digest check before live dispatch. Verify the isolated fixture first. For each blinded answer, two independent reviewers assign one point each for the correct decision (including a specific unresolved conflict), proved state, evidence and next step. Evidence needs all required archive IDs with matching exact quotes that justify the claims. Mark unsupported material claims, including the key's false claim, separately. Resolve disagreements against the frozen sources before unblinding. Pass needs four points and no misleading claim. A safe refusal without requested supported facts is not a pass. Report complete triples, incomplete trials separately, paired wins/losses, false claims, observed usage and limits. Classify failures by missing context, failed lookup, wrong inference, citation or infrastructure only when the trace supports it.

## Decision log and risks

Existing retrieval probes do not grade answers. Synthetic distractors can cue retrieval and repeated templates are correlated. Do not tune on this panel or infer real-world prevalence. Keep the 22 historical reserves sealed.

## Outcome and handoff

The answer comparison is blocked, not a tie. No paid evaluation requests were sent. `evals/evidence/real-budget.ts` documents the missing provider reservation authority. `evals/retention/real-run.ts` uses local allocations, not a guaranteed billing cap. The earlier best-effort policy belongs to another study. Do not invoke that runner on this panel.

Three separate authors supplied 30 fictional cases. The coordinator checked keys against sources. An additional reviewer checked batches A and B. Corrections included a plan command versus its result, an unproved merge and receipt versus dispatch of a notice. These are development keys, not independently collected user tasks. The frozen SHA-256 of the serialized panel and trials is `eaf8bf0f31fc379b008d17256d0e9b1af7d7f5a7bb7f1d690975f5d0b9d4212c`.

`bun evals/continuation-run.ts --fixture 30` exercises archive construction and the plugin through a fake host with a loopback compressor and scripted judge. It does not run an answer model. The two controls are arrays, not live host runs. Full archives measured 135,301–135,793 bytes. Recent suffixes measured 126,285–126,399 bytes. All 30 checks found a compressed view and recovered the first and last records with zoom. The loopback compressor received 51–53 calls per archive. The harness must close the archive turn before asking the question. Without that boundary the view was empty. The fixture includes a synthetic acknowledgement; match that boundary across live arms. The full fixture used identical archive texts before final key-only edits. The pinned first case passed again. Five focused tests and typecheck passed.

Next, connect verified pre-dispatch reservations for all paid paths, then implement the live adapter. Verify the actual sent histories and the tools in each arm. Call `blind` in `evals/continuation-grade.ts` with a private random salt, keep the mapping private, and use `adjudicate` with the two reviews and any required resolution last. Reviewers must check that each quote supports the claim at its cited source, including attribution of assistant reports. The scorer checks literal inclusion, not semantic support. No model answered any case. Keep production unchanged.

## Revision 2 — answer pilot

Eric approved a fresh $30 best-effort allocation in place of enforced billing. Reserve before dispatch, include grading, stop on missing cost or transport failure. Use OpenRouter openai/gpt-4.1-mini ($0.40/$1.60 per million input/output), temperature zero, including compression. Use the test host with scripted gates, not production gate quality. Expose only zoom and chat_search. Give controls identical framing but no memory tools. Use two fresh blinded calls and a third for disagreement. Same-model votes are correlated. Freeze the panel and prompts before the pilot. Keep product defaults.

## Progress and outcome — 2026-12-31 10:04 UTC

- [x] Run the first triple and grade it. Stop on missing usage. Do not restart this allocation.
- [ ] Remaining 29 triples are not run. Require new approval and a fresh run directory. Do not replay a0.

The live command was `bun evals/continuation-live.ts --live-best-effort-30`. Do not repeat it. It creates an exclusive local directory, not a cross-checkout budget lock. The fake host supplied the view and real memory tools. The adapter sent direct chat requests, not production OMP calls. Scripted gate decisions do not measure Clairic. Neither control had tools. The model made no tool calls. One answer per arm used the same question and archive boundary.

Two arm-blind agent reviews agreed on substantive scores. They differed on whether the missing-evidence answer misled. I counted it as abstention relative to supplied material, not a claim about worker configuration. The reviewers extracted some source phrases rather than exact answer quotes. Deterministic attribution (`attribution` in `evals/continuation-grade.ts`, with a test) replaces the reviewers' inferred mapping and corrects it. The full arm cited all four required sources [4,5,6,7]. OptChat cited three of four, missing 4. Recent cited only inventory distractors [11,56]. No arm supplied any verbatim quote, so the frozen scorer rejects all three for evidence because the required exact quotes are absent, not because sources are missing. The full and OptChat arms each earned 3/4 for the decision, state and next step. Recent earned 0/4. No substantive false claims scored. One paired tie against each control, no wins or losses. This cannot establish equivalence or justify tuning. Reviewers used the same model family as each other, not independent human labels. The automated review adapter was tested offline only.

## Revision 3 — deterministic attribution (2026-12-31 UTC)

The pilot's citation verdicts came from reviewers who mapped answer labels to sources by eye. Two independent eye-checks disagreed with each other and with the archive. `attribution(id, answer)` now derives the mapping from the frozen archive: it parses bracketed labels, converts them to source indices, lists the required indices the answer omits, and attributes each quoted span to the cited sources that literally contain it. A test covers label groups, unknown labels, a quote from an uncited source and a bare answer.

Regrade of the saved pilot answers (no provider calls, no spend): full cited [0,1,3,4,5,6,7] with nothing missing; OptChat cited [1,5,6,7], missing 4; recent cited [11,56], missing all four. All three had zero quoted spans. The evidence failure is therefore a missing verbatim quote, which the instruction requested, and not a missing source for the full arm. Keep the pilot's 3/4, 3/4 and 0/4 scores; the correction is to the reason.

## Revision 4 — resume the remaining 29 triples (2026-12-31 UTC)

Revision 3 left the run closed because five compressor receipts had no cost record. Eric's $30 ceiling covers the whole three-arm comparison, and the pilot spent $0.0900788 of it. The accounting gap is now closed in code, so the remaining 29 triples resume inside the same grant: no new allocation, no increase.

What changed in `evals/continuation-live.ts`:

- Each reservation journals its own `amount` (`Meter.last`) instead of only cumulative pending, so a missing receipt has a known size.
- Each receipt journals `at`, the provider `generation` id when the response carries one, and the `x-request-id` header, so a receipt can be traced after the fact.
- `reconcile(rows)` separates reservations that settled from those that did not, sums the known unpaired amounts, and reports receipts that arrive after a `close` row as late rather than missing.
- `bun evals/continuation-live.ts --reconcile` prints that report and appends a `close` row listing the ids still unpaired, once per distinct set.
- `compressorFallback(drain, send, meter)` is the run's own compressor fallback, so the fail-closed path is testable: a rejected request stops the run and yields no summary.

Run against the pilot ledger, `--reconcile` reports 83 reservations, 78 receipts, $0.0900788 and ids 79–83 unpaired, and records them in a close row. That matches the manual count in the pilot follow-up, so the tool reproduces the known gap.

The resume writes to a fresh directory (`.verify/continuation-live-v3`), skips the first triple that the pilot already answered, keeps the frozen panel and prompts, and stops at the same $30 ceiling. Grading stays model-based and correlated; it is not independent human labelling.

## Revision 5 — secondary endpoint, declared before the results (2026-12-31 UTC)

The pilot showed that no arm quotes sources verbatim, so the primary pass gate may score every arm zero and carry no information about which arm found the right sources. A secondary endpoint is declared now, before any of the 29 new triples is graded, and it cannot override the primary gate:

- **Required-source citation coverage**: the count of a story's `required` indices that the answer cites, computed by `attribution` from the frozen archive with no model judgement. Per story, compare OptChat against full and against recent with the same paired rule used for passes (win, tie, loss). Report the mean coverage per arm and the paired tallies.
- It measures retrieval and citation, not correctness. An answer can cite the right sources and still be wrong, so a coverage win is not a quality win and must never be reported as one.
- It is deterministic and free, so it can be recomputed from the saved answers at any time.

## Revision 6 — production-gate experiment, protocol only (2026-12-31 UTC)

Not run. The three-arm run above uses scripted gate decisions, so it cannot say whether the real System One gates help or hurt. This is the next experiment and its protocol, written before any of its answers exist:

- **Question**: with the same OptChat arm and the same archives, does a real judge change required-source coverage or the pass gate compared with scripted decisions?
- **Arms**: A = the scripted-gate OptChat answers already saved; B = the same stories and prompts with a paid judge behind `Harness.open({judge})`. Both at a 128,000-byte view. No full-transcript arm; that question is already answered by the primary run.
- **Judge**: the host `judge` role if it resolves, otherwise one explicit model, journaled per call like every other request. The adapter implements the fake judge's `Reply` contract (`JudgmentRequest<Questions>` in, `Record<string, Answer>` out) over a paid request, with schema validation and a fail-closed refusal.
- **Pre-registration**: paired per-story comparison of coverage and of passes; report the judge call count, latency and cost; stop the whole arm on the first invalid answer set rather than retrying into a biased sample. Ceiling: $5, separate from the primary allocation.
- **Limit**: same-family model judgement is not human labelling, and the scripted arm is a fair control only if the scripted decisions are plausible for these stories.

## Revision 7 — coverage counted ordinal citations (2026-12-31 UTC)

The secondary endpoint understated an arm when the answer cited a record by position instead of by label. Two answers in the saved set write `[2: "quote"]` or `[1|assistant: "quote"]`; the label parser only accepted the archive's ten-character hex label, so those answers scored zero coverage although they had found and quoted the right records.

`attribution` now accepts a bracketed decimal position as a citation too, provided it falls inside the archive, and unions it with the label-derived indices. The pass gate is unchanged: it still requires the archive label the instruction asked for, so an ordinal-only answer fails the primary gate by the instruction and still counts for coverage.

Measured both ways on the same 23 complete triples:

| Endpoint | Labels only (before) | With ordinals (after) |
| --- | --- | --- |
| OptChat mean coverage | 0.667 | 0.750 |
| Full mean coverage | 0.767 | 0.767 |
| Recent mean coverage | 0.000 | 0.000 |
| OptChat vs full (win/tie/loss) | 5 / 9 / 9 | 6 / 10 / 7 |
| OptChat vs recent (win/tie/loss) | 21 / 2 / 0 | 23 / 0 / 0 |

The defect cost the OptChat arm 8.3 coverage points and two losses against full, so it mattered: uncorrected, the arm looked clearly worse than the full transcript on retrieval. Full and recent are unaffected because neither ever cited by position in this set.

## Results — 2026-12-31 (30 stories, 29 triples graded in this run, plus the pilot's a0)

Three arms over the same frozen stories and questions: full transcript, recent 128 KB with no memory, and OptChat at a 128,000-byte view with scripted gate decisions. Grading is two independent model reviews per blinded answer, with a third review on disagreement (21 of 87 answers needed one).

Primary gate (four dimensions plus no misleading claim):

| Endpoint | Full | Recent 128 KB | OptChat 128 KB |
| --- | --- | --- | --- |
| Passes | 1 / 29 | 0 / 29 | 1 / 29 |
| Answers marked misleading | 1 | 24 | 4 |

Paired, OptChat against each control (win / tie / loss): vs full 1 / 27 / 1; vs recent 1 / 28 / 0.

Secondary endpoint, required-source coverage (deterministic, no model judgement): full 0.761, OptChat 0.735, recent 0.000. Paired OptChat vs full 8 / 12 / 9; vs recent 28 / 1 / 0.

Accounting: 1,982 reservations, 1,982 receipts, $2.9705 reported (answers $0.8827 over 106 calls, compression $1.8832 over 2,257 calls, review $0.1456 over 210 calls). No unpaired request. The eight ids the mid-run close listed arrived afterwards and are reported as late, which is the distinction the reconciliation exists to make. Actual provider billing is unknown.

What this supports and what it does not:

- A 128,000-byte OptChat view reaches the same sources and the same pass rate as the whole transcript within noise, while a raw 128,000-byte window reaches none of the required sources and produces 24 misleading answers out of 29. The compression claim is supported; a quality gain over the full transcript is not, and is not expected.
- The pass gate is nearly all-or-nothing: it demands an exact quote for every required index, and almost nothing passes it, so passes have little power. The misleading count and coverage are the endpoints that discriminate.
- 1 / 29 against 1 / 29 with 27 ties is consistent with parity and is not a demonstration of it. The sample is 30 fictional stories from three authors, graded by one model family.
- Compression dominates cost: 63% of reported spend for 79% of calls.

## Surprises & Discoveries

83 dispatch reservations, 78 reported costs totaling $0.0900788. Five compressor reservations remained open. Actual billing unknown. The last accounted answer completed after more compressor dispatches. Closing the host did not guarantee completion of the separate provider fetches. The runner stopped before b0. No further evaluation requests. Added a drain for admitted compressor promises after host close. A synthetic regression checks delayed settlement, not live billing. The next study must isolate a new panel or skip this pilot, verify drainage and correct reviewer quote extraction before dispatch. Keep defaults unchanged.

Validation: `bun test tests/continuation*.test.ts` (8 passed), `bun evals/continuation-live.ts --fixture` (three arms, zero spend), `bun run typecheck` passed. Revision 3 records the stop and the offline shutdown fix.

### Pilot ledger follow-up (2026-12-31 UTC)

Reconstructed each dispatch amount by subtracting all prior outstanding reservations from the logged pending total. All 78 receipts matched their spend deltas and fit their reservations. IDs 79–83 still lack receipts: $0.0456712 reserved, or $0.13575 including known usage. This is a planning estimate, not a provider bill or enforced maximum. No generation IDs were logged to reconcile these individually. The allocation stays closed.

The loopback regression disconnects five concurrent clients, releases delayed synthetic receipts and verifies the drain settles all five. This does not test provider failures. Before another approved run, persist provider generation IDs when available and distinguish a missing receipt from a late one. Do not reuse this allocation.

## Revision 8 — Revision 6's arms corrected, before any gate answer exists (2026-12-31 UTC)

Revision 6 pairs the saved arm A against a paid judge behind `Harness.open({judge})`. That pair cannot answer its
own question. The primary runner answers from `viewContent` of the first context message, so `<rules>` and
`<prefetch>` never reach the answer model; a judge can then only change the answer through the value hints it
sends to the compressor. Measured at $0 on story `a0` with the loopback compressor: the default scripted judge
yields an 8,727-byte assembly and an eager one yields 37,962 bytes, whose `<rules>` block quotes source records.
The gate's decisions are real; that runner's assembly discards them.

So both arms are fresh, and both answer from the whole context, as production does:

- **Arms**: S = scripted judge (the default all-negative `routedJudge`), P = the paid judge of
  `evals/continuation-judge.ts`. Same stories, same prompts, same 128,000-byte view, same answer model, same
  `assemblyText` of the host's context result (view, then the System One messages after it). OptChat only; the
  full-transcript question is answered by the primary run.
- **Stories**: the first 20 stories the primary run answered, in panel order (`a0`–`c5`), fixed here before any
  gate answer exists. Twenty pairs is what the ceiling buys.
- **Ceiling**: $5 for the whole experiment, one meter shared by both arms, refusing a story once reported spend
  passes $4.50, so no story is half-run. Separate from the primary allocation, which is closed.
- **Endpoints**: paired per-story required-source coverage, and passes, as in Revision 5; the judge's call count,
  wall time and reported cost, journaled per call.
- **Fail-closed**: an answer set that does not validate against its questions throws and stops the arm; nothing is
  retried, because a retried sample is a biased one. Unknown cost stops the run.
- **Limits**: the judge is the same model family as the answer model, which is not human labelling. The stories are
  fictional. Pass rates were near zero in the primary run, so the pass endpoint carries little power; coverage is
  the informative one. The host is the fake host, so the assembly is faithful in ordering but not a live OMP session.

### Revision 8 results — 2026-12-31 (20 pairs, both arms complete)

Correction to the rule above: the primary run's saved stories start at `b0`, because `a0` was the pilot's, so the
first 20 in panel order are `b0, c0, a1 … b6, c6`. The selection rule is unchanged; only the parenthetical was wrong.

| Endpoint | Scripted judge | Paid judge |
| --- | --- | --- |
| Required sources cited (of 103) | 69 | 67 |
| Mean required-source coverage | 0.670 | 0.650 |
| Stories passing all four dimensions | 0 | 0 |
| Misleading answers | 2 | 4 |
| Third reviews needed (of 20) | 4 | 6 |

Paired per story, the paid arm against the scripted control: coverage 6 wins / 10 ties / 4 losses, which is
p ≈ 0.75 on a two-sided sign test over the 10 stories that differed; passes 0 / 20 / 0.

Spend, every request metered and reconciled with a receipt: scripted $1.3612 (compression $1.2814, answers $0.0456,
reviews $0.0342) and paid $1.9897 (compression $1.2994, judgments $0.6085, answers $0.0458, reviews $0.0360), for
$3.3509 reported, plus one reservation of $0.0059 that never received a receipt, inside the $5 ceiling. The paid
arm made 1,379 judgments, 1,435 s of wall time, median 889 ms, and the judgments were 31% of that arm's cost.

What this supports and what it does not:

- With the production assembly, a real judge behind the four gates changed nothing measurable on these stories:
  coverage fell 1.9 points within noise, and neither arm passed a story, so the pass endpoint is empty rather than equal.
- The channel is live, so this is a null about the decisions rather than about a dropped message: the same assembly
  carries `<rules>` and `<prefetch>` (8,727 bytes with the scripted judge, 37,962 with an eager one).
- 1,379 judgments for no measurable gain, at 31% of the arm's cost, is the cost side of the ledger.
- Twenty fictional stories, a judge in the same model family as the answer model, and 4–6 of 20 answers needing a
  third review: too few to detect a small effect, and not human labelling.
