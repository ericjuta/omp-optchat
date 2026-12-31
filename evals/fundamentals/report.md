# Which details reach the model before it searches?

**Decision: keep the current allocation.** No policy cleared the development screen in [the plan](../../plans/fundamentals.md). Do not spend money on a provider comparison yet. This study used no provider calls. It measures the presence of exact identifiers, not answer accuracy or the effectiveness of live OptChat with its tools.

## The result depends on the query

Each positive case needs every target in a piece covering its original record. A match in a different range does not count. A win or loss means a change from A on the same case. The second column uses clues from the source itself. The last column uses the real next user text instead.

| Allocation | Source-derived clues, hits / 158 | Wins : losses vs A | User turns, hits / 16 |
|---|---:|---:|---:|
| A. Summary control | 3 | — | 2 |
| B. Recent passages | 7 | 4 : 0 | 1 |
| C. Passages with decision, work or result cues | 4 | 1 : 0 | 1 |
| D. Passages ranked by query terms | 157 | 154 : 0 | 1 |
| R. Pseudorandom passages | 5 | 2 : 0 | 2 |
| F. Tagged lines from users, assistants and work reports | 5 | 2 : 0 | 1 |

No full transcript (E) fit the matched budget. That is no comparison, not zero correct. D improved on 36 stores with clues, including both targets on 35/35 distant pairs. On real turns, it lost one case and tied 15. R gained one and lost one. Neither meets the rule to improve on both groups. Repeating a deterministic replay checks reproducibility, not statistical confidence.

**The source supplies the search terms.** We removed the identifier but used up to eight other words from its neighborhood. D can find the passage by those words alone. This is a useful positive control for search. It is not a realistic estimate of proactive retrieval. The clue cases include 71 older tool results, 31 recent records, 35 distant pairs, 12 possible open items, eight possible revisions and one directive. The last three labels are keyword filters, not verified user intent.

For each eligible history, we also chose one real user request where a subsequent assistant or tool call reused an identifier seen in just one earlier message, at least 32 messages back. We did not give the policy that later response. This is a proxy for continuation, not proof the identifier was necessary. Eleven earlier occurrences were tool calls and five were tool results. Nine of the 16 queries shared no alphanumeric term of four or more ASCII characters with the target record. This diagnostic uses whole terms, not the ranker's substring matches.

**One exploratory change:** use the same D ranker but add up to 40 terms from recent dialogue to its query. The query changed in 13/16 cases. Recovery stayed at 1/16. Reject this change. Do not optimize on these same 17 turns again.

## Review and correction

The first pass (`9536402`) divided the past into roughly 128 ranges. On that approximation A scored 1/17 and D 0/17. The query expansion also scored 0/17. Review found that the layout could merge records that the real byte threshold would leave separate. A cut inside a longer version could also create a false match. We replaced the layout with the settled reconstruction and checked clipped matches against offsets in the source. One more follow-up exceeded the serialized cap. The table above gives the corrected results. The clue counts and the rejection did not change. This is a correction on the same data, not an independent confirmation.

## Where loss starts

The 158 clue tasks contain 193 source identifiers. A single-record node retained 15/193: 9/9 from inputs of at most 512 bytes and 6/184 from longer inputs, including the speaker label. At widths of 2, 4, 8, 16, 32 and 64 messages, the counts were 11/193, 5/192, 4/192, 2/191, 1/188 and 0/181. The denominator includes only built nodes covering the target through that level.

Most literal losses in **this selected sample** preceded the first merge. It favors rare flags, filenames and versions in long outputs. It does not estimate how much meaning a summary loses. Original records remain available to retrieval tools. A summary can support a task without repeating the target.

## Method and limits

The [plan](../../plans/fundamentals.md) gives the commands. The first comparison used `9536402`. From 113 local views, 49 had fewer than 512 records, and five did not pass snapshot validation. We froze 59 by digest and used 37 for development (101,630 messages). We did not score the 22 reserve stores. Splitting uses the store path group. No selected histories shared an exact eight-message run. Related projects or shorter excerpts can still overlap. Do not treat stores as independent participants.

There were 217 probes. Seven exceeded the 128,000-byte cap with framing. The remaining 210 included 36 negative controls with no canary leakage. These controls detect an accidental query echo, not a model's ability to abstain. The scripts check source hashes and regenerate the same probes without writing chat text. The manifest is private. A moved or missing file can prevent replay.

A uses the stored summary view for the clue tasks. For continuation only, it uses a reconstruction that appends one built leaf at a time and merges in production age order from over 128,000 to at most 64,000 bytes of node text, assuming available parents are ready, not the original on-wire request. Old summary generation times are not verified. No policy receives later raw messages or a node spanning the cut. Actual gates, tools, retrieval decisions, cache hits, model latency and answer quality are outside this replay.

B, C, D, R and F use a common prefix of existing summaries. They merge eligible pairs in age order to reserve about 20% of A, up to 16,384 bytes. The total cannot exceed A, including framing and source labels. On the clue cases, A used 15,913,556 bytes across all prompts. D used 15,913,506 including 13,357,271 in the common summary prefix. Those bytes do not establish a cache benefit. F tags complete lines with keyword matches. It is not a system for determining which instruction still applies. Never send the experimental passages as trusted instructions.

## Separate operating audit

From Dec 27, 2026 at 13:01 UTC until Dec 31 at 00:00 UTC, 105 of 113 directories had a metrics file. The audit counted 34,560 dated rows across versions. It excluded 11,854 malformed or undated rows across the files. This is not the frozen development set or an effect estimate for one release.

- Of 14,129 sampled first merge replies, 5,144 exceeded the requested length. Of those, 3,468 were within 32 extra bytes. Another 242 first attempts had no qualifying sample. We saw 1,642 second attempts and 14,371 first merge attempts. They lack pairing IDs. Do not interpret the ratio as a measured saving.
- The compressor made 25,378 calls, including 1,904 retries. Retry provider intervals summed to about 2.65 hours, not time the user waited. Positive cache reads appeared on 24,753 compressor calls, not necessarily main calls. Reported compressor cost was $0.68. Actual billing is unknown.
- Value scoring accounted for 8,610 of 9,123 judge calls and $2.53 of $3.19 reported, with 38 failures and 38 unknown costs. Prefetch accounted for 263 calls, rules 233 and recall 17. Counts alone cannot show which gate improves answers.
- We saw no request refusals, no write failures and four close records without errors. There were 27 host compactions, four with `anchor-not-kept`. Outage rescue calls lack an explicit label. Do not infer that rescue never ran or that four closes establish reliability.
- In the separate development sample, 28,659 of 46,152 records over 512 bytes were tool results. Of 101,395 stored parent nodes with both inputs, 75,936 had combined inputs over 512 bytes. Those counts indicate where to investigate, not how many provider calls could safely be eliminated.

## Second screen: first summaries and task links

We reused the 37 development histories, not the reserve. Two deterministic runs matched. The first test packed complete source lines with missing identifiers into the existing byte budget of each long tool result's summary. It kept a prefix of the original prose where space allowed. Unlike the earlier rare-identifier sample, this counts every distinct matching identifier once per source message.

Across 28,659 long results, 13,834 summaries changed. Recovery increased from 18,144 to 57,621 of 117,066 identifiers (15.5% to 49.2%). The variant gained 46,237 and lost 6,760. It displaced 3,190,916 of 10,008,708 summary bytes. That is displaced text, not a measure of lost meaning. This test favors the very identifiers the algorithm selects. It does not measure later merges or answers. **Do not replace prose.** Test an auxiliary index instead.

The second test linked prior steps through shared artifacts, such as paths in commands and their nearby results. It used the same byte cap as the control. It recovered 1/16 targets, tied lexical retrieval on every case and lost one against the settled control (2/16). One other turn exceeded the cap. Reject the change. Do not use these turns to tune another ranking rule.

## Before a new study

Obtain permission before collecting source-verified tasks. Do not select for a later identifier. Include changed instructions, open work, conflicts, multiple sources and questions with no answer. Require a specific next action or abstention and supporting evidence. Keep missing cases separate from invented canaries. Review ambiguous labels and privacy before freezing a new split by project. Leave the old reserve sealed. See [task design](tasks.md).

Test whether a compact index of task state can select a source **without words from the answer**. Compare with A plus normal tool access. Separately test value scoring on and off, holding other gates fixed. Before any live run, obtain approval for the corpus, scorer, budget and stop rules. Compare paired correctness, misleading answers, evidence, total spend including unknowns, user wait and cache reads. Keep the 128,000-byte view, Clairic and all other production settings unchanged.

## Cold source lookup (development diagnostic)

We forced the production `gatherEvidence` selector to search the stored originals before each of 17 follow-ups. We used fresh in-memory readers with text and kind only, not live metadata, disk traversal or a model. The eight-passage, 16,384-byte tool allowance is separate from the view. This includes the turn excluded by the earlier view cap, so do not compare these rates as paired arms against the 16-turn screen.

The unchanged user request returned 136 passages but **0/17** target records. After seeing this result we supplied the target identifier itself as a diagnostic. This recovered the exact identifier from the right record **7/17** times (first passage once). One result was incomplete in each run. Both runs of the final comparison matched. The second query leaks the answer by design and cannot count as a candidate.

These probes select identifiers absent from the question but reused soon afterwards. Reuse does not establish need. This does not measure answer quality, agent query formulation, `chat_search`, or the Clairic extractor. Do not automatically inject these passages.

### Where cold lookup misses

Two development replays agreed. Of 17 unchanged requests, six complete misses shared no normalized substring term with the target record, ten shared at least one, and one lookup was incomplete. Two complete misses filled all eight slots with earlier passages containing every query term. Changing the tie-break alone cannot solve the no-overlap cases.

With the answer supplied, **all nine complete misses** filled all eight slots with earlier passages containing every normalized term. The index scores term presence and breaks ties by ascending source ID and offset. It does not reward the intact identifier. This explains how term matches can crowd out the source without an indexing failure. One additional lookup was incomplete. No other returned record rescued a literal in either arm: the probe construction requires a unique earlier owner, so this is a consistency check, not independent evidence.

## Should an intact name win a tie?

**No change.** [The offline candidate](ties.ts) prefers a whole, case-sensitive identifier among equally scored passages only when the question names one distinct identifier recognized by the probe parser. It preserves the eight-passage and 16,384-byte limits. It made no difference on actual user requests. In a [synthetic counterexample](../../tests/fundamentals-ties.test.ts), it moved a stale note to the top and pushed a user's correction out of the result. This demonstrates a risk, not its frequency.

| Development query | Histories | Complete calls | Control → candidate hits on complete calls | Hits on partial calls (unchanged) |
|---|---:|---:|---:|---:|
| Original follow-up, target name absent | 17 | 16/17 | 0 → 0 | 0/1 |
| Answer supplied instead of follow-up | 17 | 16/17 | 7 → 16 | 0/1 |
| Actual user request with one name | 9 | 16/19 | 8 → 8 | 3/3 |

The first two rows use the same historical cuts. A hit requires the identifier in the original record's returned bytes. On the 16 complete follow-ups, six had no matching window with the identifier. Nine had one whose best score fell below the eighth result. Only one tied at the cutoff. Supplying the answer instead produced nine gains in nine histories and no losses, but also displaced nine passages. First-passage hits rose from 1 to 16. That diagnostic supplies the very string it rewards.

The third row takes up to four latest user requests per development history with one distinct name, at most 1,000 characters and at least 32 prior records. No match was required for entry. An intact prior mention existed for 13/19. Both arms found one in 11/19, always in first position. The other two available names ranked below the cutoff. No ordering changed. A mention need not settle the question. The panels can overlap and should not be pooled.

**Use the existing locator when the name is known.** With the literal alone, the `Memory.search` implementation behind `chat_search` located the source in its first eight IDs on 17/17 answer-supplied probes and 12/19 named requests (12/13 with an earlier mention). A matching ID's snippet contained the string in each success. We excluded recursive sources from credit. This is a message locator with a different query and budget, not a head-to-head passage or quality score. It does not tell the assistant which identifier to use on an uncued request.

**Read limits.** All five partial calls came from **one history**. Each stopped at the 32 MiB read allowance. One more identical query on each index advanced coverage by reading another 6,060,148 bytes per call, then reached the 64 MiB index accounting limit. None completed or changed target recovery. Do not infer a general failure rate or automatically retry. A partial result is not proof of absence.

**Checks.** Both replays matched. Unlike the earlier text-only diagnostic, this one uses `readSourcePage` with traversal charges and preserves result links for recursion filtering. It does not reconstruct all work metadata. For each complete query we checked the replayed control against cold `gatherEvidence` for match count, returned ranges, text, order and scores. Partial calls keep the production result. No oversized or spanning query required exclusion. The offline sort runs outside the live deadline. These results say nothing about production latency, spend or supported answers. The 22 reserve histories remain unscored.
