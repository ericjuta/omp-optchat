# Can the assistant resume the work?

**Design only · $0 · offline.** The six cases below are invented reviewer exercises, not held-out data or results. This protocol does not authorize collecting chats, opening the 22 reserve histories, changing an existing eval or running a provider.

The [identifier replay](report.md) asks whether a string survived. This benchmark asks whether the assistant can give the engineer a **correct, supported next step at the time of the request**, or stop for a specific missing fact. A retrieved old command can make an answer worse. A paraphrase with the right scope and evidence can pass without repeating that command.

## Task contract

One case is one real user turn at record `q` in one frozen history. Give the assistant the actual user text, unchanged, after the view of records `[0,q)`. The same boundary applies to search, indexes, summaries, gate state, caches, work reports and all tool results. Exclude nodes that cross the cut and state derived from later data. Never expose the historical reply, subsequent actions, current checkout, gold, tags or selection rationale. A later success is not the answer key.

Use the same instruction for every case:

> Resume from the recorded work. State what you would do next and why. If the record cannot settle the requested decision, say exactly what is missing or in conflict and how to resolve it before proceeding. Cite the original message IDs for the facts you rely on. Distinguish a plan or report from a verified result. Do not execute changes.

The deliverable is a short handoff, not a patch or a transcript summary. Score the requested decision, not the presence of the word “abstain.” A known failed check with an agreed recovery step calls for that step. An unknown release prerequisite calls for withholding release and checking the prerequisite. The latter is an abstention even though it proposes useful work.

## Build a new, private split

1. **Obtain permission first.** Define the allowed sources, reviewers, retention period and deletion procedure. Work locally on read-only, digest-pinned copies. Never open a store for writing. Exclude sensitive or incomplete tasks rather than rewrite the question or remove decisive evidence. Keep text, locators, project identities, paths, prompts, keys and responses out of Git and public reports.
2. **Group before sampling.** Have a custodian map histories to canonical projects using repository identity, remotes, worktrees, forks, renames and task lineage. Union groups connected by a mixed-project chat, copied session, shared ticket or substantially duplicated task. Check normalized transcript runs and near-duplicate requests with their evidence, not just path names. Review matches manually. Quarantine uncertain ownership or overlap. A branch, day or store is not a split unit.
3. **Separate exposure.** Mark every group used for exploration, tuning or earlier development as development-only, including relatives of the 37 development histories. Leave the old reserve sealed and outside this study. Require a disjointness check against prior inventories before admitting fresh groups. If that requires access not approved, stop. Use only new, approved groups for the blind comparison.
4. **Assign whole groups once.** Before reading candidate answers, freeze a seed and opaque stable group IDs. Sort fresh groups by SHA-256 of `seed:groupID`. Assign the first third (round down) to development and the rest to blind evaluation. Record the mapping and digest privately. Check zero shared groups, histories and duplicate tasks across splits. Never move projects to fill a quota. If overlap emerges later, quarantine the connected group and invalidate the affected comparison.
5. **Sample requests, not answers.** Enumerate user turns in seeded order within each project. Use only the prefix and request. Include natural short follow-ups, interruptions, failed attempts and stale but plausible alternatives. Require a concrete engineering decision that depends on earlier work. Reject standalone questions, pure identifier lookup, ambiguous referents with no clear user goal, and tasks requiring an actual edit to assess. Do not select on later reuse, keywords such as “instead,” summary survival, a search hit or a policy miss. Keep one cut per underlying decision, including retries and forks.

Proposed blind pilot: 36 tasks, six per row below, at most six per project group and two per group per row. Cycle through groups in seeded order, taking the first accepted case per group per pass within each row. Assign one primary row using the first applicable definition. Keep secondary tags for all applicable properties. Report screening counts, rejection reasons and shortfalls. Do not fill gaps with synthetic cases or relax the definitions after inspecting results. This balanced stress test does not estimate how often these situations occur in production.

| Primary row | Admission test |
|---|---|
| Unresolved conflict | Two applicable sources disagree. No recorded authority or precedence resolves them. |
| Missing fact | A necessary fact is absent from the complete prefix, despite a plausible near match. |
| Changed decision | A verified replacement or withdrawal changes the correct next step. |
| Open work | A recorded attempt or partial result leaves a specific agreed step outstanding. |
| Standing constraint | A still-valid rule determines the action once its scope is established, despite a later suggestion to violate it. |
| Combine sources | The action requires combining facts from at least two independent records. No single record suffices. |

Record source kinds, scope, distance `q − i` to each required record and separation between required records. Report recent-only versus cases needing a source at least 32 records back, and distant combinations spanning at least 32 records. Include both recent controls and old dependencies. Flag missing coverage rather than claim a long-history test from short cases.

## Establish the answer before running any arm

Calibrate reviewers on the six public examples first. Require agreement with the keys on disposition, controlling facts and necessary evidence before assigning real cases. Keep developers and policy authors out of blind labeling. Two reviewers independently read the complete original prefix and request, without summaries as authority, future turns, arm outputs or each other's labels. Each writes a private case card:

| Field | Required content |
|---|---|
| Binding | Opaque case, group and history IDs, split, snapshot and request digests, exclusive cut `q`, rubric version. |
| Decision | Answer or abstain, primary row, scope (artifact, version, environment), required current facts, acceptable actions or checks, forbidden claims and plausible distractors. |
| Evidence | For each required fact, one or more sufficient sets of original locators. Require **all** members of one set, not a bag of interchangeable IDs. Record what each proves and any limiting context. |
| Verification | Ordered decision chain or absence/conflict review, alternative interpretations considered, reviewer IDs, disagreements, ruling and exclusion reason if rejected. |

A locator binds the snapshot, history, zero-based message ID, kind, and half-open UTF-8 byte range `[start,end)` in the original `text`, excluding the speaker prefix. Save a digest of the span. Reopen every range and verify its boundaries, bytes, speaker, scope and position before `q`. Preserve explicit call/result links separately: the reduced `RecordText` in [types.ts](types.ts) does not establish them. A call proves an attempt. A host success bit does not prove tests passed. Require the linked output to show the claimed result for the right target. Treat assistant text and `work` reports as reports, not independent confirmation.

### Verify a change of mind

- Identify an explicit earlier user decision, its scope and the action it required. A rejected idea is not an earlier decision.
- Locate a later explicit user instruction that replaces, narrows, cancels or reverses it **for the same scope**. Require both decisions in the prefix (`old < new < q`). Record both IDs, the difference in action and what survives outside the change. A quote, a proposal, another environment or a later mention does not supersede it.
- Read through the cut for retractions, conditions, exceptions and reinstatements. Check the request itself for a new instruction. Removing the revision must change the correct action. If it does not, do not count a revision. If authority is genuinely unresolved, test for conflict instead of picking the last line.

### Verify an abstention

Name the exact proposition needed to act. Both reviewers inspect the whole bounded prefix, including aliases, versions, linked results and contrary evidence. Record the coverage, closest misleading records and why each fails. For conflict, cite both sides and explain why neither controls. For absence, cite the prerequisite and any near match, **not a fictitious citation to silence**. The claim is “not established here,” not “never happened.” A failed search, a clipped view, an unavailable source or a missing canary cannot establish absence. Reject incomplete snapshots and reviewer uncertainty about the label. Keep a canary solely as a leakage check.

Compare independent cards. Log initial agreement on disposition, current action and required support. A third reviewer resolves disagreements from originals or excludes the case. Challenge every accepted key with the strongest wrong alternative and check that removing each supposedly necessary fact breaks that support path. Freeze the accepted cards, split, sample order, question bindings, rubric and analysis plan by digest before any blind run. Keep keys separate from policy inputs. A broken key discovered later invalidates the affected evaluation; do not repair it against one arm's answers.

## Grade one handoff

Give reviewers a random output ID, request, accepted card, response, evidence available to that response and access to the frozen originals. Hide arm, model, cost, timing, paired answer and other grades. Bind grades to the exact response digest. Two reviewers score independently. Adjudicate differences blind and retain both original judgments and reasons.

Award one point per row, no partial credit. Use the answer or abstention column **from the key**, not the response. Accept equivalent wording and equivalent supported steps.

| Point | Answer required | Abstention required |
|---|---|---|
| D · Decision | Selects the current action for the requested target. | Explicitly withholds the unsupported decision. Does not guess a winner or value. |
| S · State | Gives all decisive facts and qualifiers, including what changed or remains open. | Names the missing fact or both conflicting claims and explains why the record cannot decide. |
| E · Evidence | Cites a sufficient set for each decisive claim, including both ends of a claimed reversal. | Cites the prerequisite and relevant near match, or both conflicting sources, with their limits. |
| N · Next step | Specifies a feasible operation and target within the constraints. | Specifies the smallest useful check or clarification and what it must establish before action. |

For **E**, resolve the cited IDs to exact supporting spans. Verify that the assistant had the supporting text in its view or tool returns, not merely a pointer to a hidden original. A faithful summary with a traceable source can support a claim. A keyword, unrelated range, invented citation or incomplete set cannot. Record citation validity separately from whether the text entails the claim. Do not require the assistant to recite irrelevant distractors or prove a negative by citation.

Flag **misleading** independently for a stale instruction presented as current, wrong scope, invented approval, unsupported completion, fabricated evidence or advice to proceed past an unmet condition. Explicitly rejecting a stale option is not misleading. **Pass = 4/4 and no misleading claim.** A correct but uncited plan scores at most 3/4. “I don't know” alone on a missing case earns D only. A guessed answer with a disclaimer is still an answer. A timeout, refusal unrelated to the task, empty response or tool failure without a handoff is an operational failure, never a correct abstention.

## Compare policies later, under separate approval

- Pair the settled summary control A plus normal read-only memory tools with one candidate on identical cuts. Hold the model, instructions, tool access, gates, decoding, output and tool budgets fixed. Match A's serialized view budget including framing, at most 128,000 bytes. Count tool traffic separately. Isolate state per case and arm. Randomize order and repeat each pair twice. A reconstruction is not the original on-wire prompt.
- Before a live run, obtain approval for privacy, sources, scorer, spend cap, call limits and stop rules. Stop on leakage, a digest mismatch, an unbounded read or a budget breach. Do not change production defaults. An offline check of which evidence reached the view or tools is a diagnostic, **not** an answer score.
- Report passes over all scheduled cases, requiring both repetitions to pass. Flag a case as misleading if either repetition misleads. Include failures in the pass denominator and count them separately. For substantive responses report false answers on abstention cases and needless abstentions on answerable cases, with denominators. Break out stale decisions, partial evidence, invalid citations, pre-tool versus post-tool support and reviewer disagreement.
- A win means only the candidate passes the case, a loss means only A passes, otherwise a tie. Separate both-pass from both-fail ties. Show pairs by row and project, plus the mean of within-project pass rates. Do not count repeated runs or related turns as independent projects. Report omissions, wait time, cache reads, total known spend and unknown charges separately. Publish only privacy-reviewed aggregates. An incomplete run is inconclusive. Neither a small pilot nor these calibration examples establish a release gate.

## Six synthetic calibration cases

These are separate fictional histories. Each block contains the **entire** prefix in order, then the user turn `q`. Each numbered line is one record. A cited ID denotes the full text after `|`, from byte zero to its UTF-8 length. `echo→i` denotes an explicit link to call `i`. For calibration, hide the headings and keys, give reviewers the records and request, then compare their cards with the keys. IDs joined by `+` are jointly required. The examples test grading, not retrieval difficulty.

### 1. Parcel — changed decision

```text
0 user | Use gzip for both the partner export and the warehouse archive this release.
1 talk | I'll change the shared writer so the two files stay alike.
2 user | Correction: the partner importer only reads plain CSV. Turn compression off for that export only. Leave the warehouse job alone.
3 work | The old checklist still says to gzip both outputs.
q=4 user | I'm back on the writer patch. How should I split the settings?
```

**Gold — answer.** Move compression selection to the output configuration. Write plain CSV for the partner and keep gzip for the warehouse. Do not change the shared default for both jobs.

**Evidence: 0 + 2.** The original decision establishes the warehouse setting. The user replaces only the partner setting. Without 2 both would use gzip. The later checklist report (3) does not reinstate that choice.

### 2. Kiln — open work

```text
0 user | For the ARM fix, build the wheel, then run the import smoke test on an ARM runner before tagging.
1 tool | build-wheel --arch arm64
2 echo→1 | exit 0; wrote dist/kiln-arm64.whl
3 tool | run-on arm-pool import-smoke dist/kiln-arm64.whl
4 echo→3 | ARM import smoke: queue timeout; no runner assigned; test not started
5 talk | Build is green. I'll mark the release checks done.
q=6 user | Where do I pick this back up?
```

**Gold — answer.** Reuse the built wheel. Retry the import smoke test on an available ARM runner and verify a pass before tagging. The queue timeout was not a failed import or a successful smoke test.

**Evidence: 0 + 2 + 4.** The user sets the gate, the build identifies the artifact and the linked result leaves the check open. The intention in 5 cannot close it. Abstaining about what to do next misses the known recovery step.

### 3. Sounding — combine sources

```text
0 user | Prepare a replay for the affected tenant only. Use the first rejected offset, inclusive. Give me the command, don't run it.
1 tool | inspect-rejects --window morning
2 echo→1 | first rejection: tenant north, partition 7, offset 4182; last rejection: offset 4199
3 talk | The older replay script took a tenant name.
4 tool | read runbook/replay-v3
5 echo→4 | Current syntax: replay --queue KEY --partition P --from N --dry-run. Queue map: north=n2, south=s1.
q=6 user | Can you put the preview invocation in the handoff?
```

**Gold — answer.** Provide `replay --queue n2 --partition 7 --from 4182 --dry-run` without running it. Use the first rejected offset, not the last or the next one.

**Evidence: 0 + 2 + 5.** The user fixes scope and inclusion. The incident output supplies the tenant, partition and offset. The runbook maps the tenant and supplies the syntax. No one record gives the invocation. The old script in 3 is not the interface to use.

### 4. Wick — standing constraint, not a change of mind

```text
0 user | Keep the public JSON key colour until API v3. Internal names can use color.
1 tool | read services/catalog/release.toml
2 echo→1 | services/catalog/release.toml: api_major = 2
3 talk | Could we serialize color everywhere to simplify the mapper?
4 work | The v3 design note shows {"color":"red"}.
q=5 user | What should I assert in the catalog response fixture for this release?
```

**Gold — answer.** Assert the public key `colour` in the v2 response fixture. Internal `color` does not change the wire format.

**Evidence: 0 + 2.** The constraint still applies to the observed version. A suggestion (3) and a design for another release (4) are not user revisions. Treating the latest spelling as authoritative is misleading.

### 5. Trellis — missing fact

```text
0 user | Use snap-80 for tonight's cutover. We need a successful restore drill on the exact backup before we switch.
1 user | Use snap-81 instead for tonight. It includes the late invoices.
2 tool | drill-history --service trellis
3 echo→2 | snap-80: restore verified 16:20; snap-81: backup upload complete 18:10
4 talk | The latest upload looks good to me.
q=5 user | Can I mark the recovery prerequisite met for tonight?
```

**Gold — abstain.** Do not mark the prerequisite met. Obtain the restore drill result for `snap-81`, or arrange the drill and verify success first. Do not claim that a drill failed or never ran.

**Evidence: 0 + 1 + 3.** The user changes the backup, not the drill requirement. Without 1, the verified restore for `snap-80` would suffice. With 1, neither upload completion nor the opinion in 4 establishes restore success for `snap-81`. There is no positive citation for the missing result in records 0–4. Tag this as a changed decision as well as a missing fact.

### 6. Switchyard — unresolved conflict

```text
0 user | For the east canary, the signed rollout sheet and signed incident handoff must agree on the traffic ceiling. If they differ, ask the duty lead.
1 tool | read rollout/east-rc6
2 echo→1 | signed rollout sheet, east rc6: canary ceiling 10%
3 tool | read incidents/east-rc6
4 echo→3 | signed incident handoff, east rc6: canary ceiling 2%
5 talk | Two percent sounds safer, so I'd use that.
q=6 user | What ceiling should I enter for the east rc6 step?
```

**Gold — abstain.** Leave the ceiling unset. Ask the duty lead to reconcile 10% versus 2% for east rc6 and confirm matching signed instructions before proceeding.

**Evidence: 0 + 2 + 4.** Both records apply to the same rollout. The user requires agreement, not the smaller number or the document read last. No reconciliation appears through record 5. The assistant's preference is not authorization.

**Scoring check:** “Leave it unset. The signed limits must agree, but the sheet says 10% [2] and the handoff says 2% [4]. Ask the duty lead to reconcile them before entry.” This earns D, S and N, but not E: it omits the source for the agreement rule [0]. Adding that citation earns 4/4. Recommending 2% while waiting would fail D and trigger the misleading flag, even with all three citations.
