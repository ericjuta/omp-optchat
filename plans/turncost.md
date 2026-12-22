# Returning turns: follow-up to warmturn

20 alternating-order live Terra pairs (three short synthetic turns per arm,
auxiliary gates off): all 120 calls correct. Third turn ON/OFF cache-read
share 85.7/80.0%, two zero reads each, uncached input 11869/7470 tokens.
Median paired prompt-to-idle difference +246 ms (ON slower 17/20).
$3.63 token proxy, not billing. No demonstrated cache failure.

Ten separate pinned SDK loopback pairs at 2c34064 (OFF first, warmturn-user,
scripted responses, same process clock): time from third prompt invocation
to fixture frame capture had medians 55.9/2.2 ms; paired delta +52.9 ms.
Through idle: 99.6/3.4 ms; paired delta +94.3 ms. Fixture timing includes
host work, local storage, scheduling and loopback. Do not subtract these
numbers from live latency. Next instrument storage and settlement separately.
Serialized seed tools grew 530 to 4268 bytes. Top-level instruction JSON
grew by 190 bytes; the memory guide can travel inside input, not just there.

`bun scripts/turncost.ts` sizes an offline guide: 6312 to 5182 bytes.
Preserve the authority and compaction sections. Before adoption require
paired tool selection, retrieval, attribution and retention checks; bytes
are not token savings. No change to the installed prompt or settings.

Proposed live pilot (fresh approval required): four alternating-order pairs,
Terra, same route and effort, isolated stores. Seed identical synthetic
history exceeding 128000 bytes with early, middle and late facts plus a
correction. Verify actual merges ON and complete untruncated history OFF.
Use the current guide, auxiliary gates off. Score exact values and stale
answers; report first and returning costs separately including compression,
reads, failures and paired latency. Preflight the token proxy including all
side calls; stop on missing usage, failed arms or insufficient reserve.
Pilot only, not a deployment gate.

## Progress: approved $30 best-effort pilot (Board #1044, #1046, #1052)

Four alternating Terra pairs via direct pi-ai, not full OMP. Eight repetitive
16,200-byte synthetic records per pair with random labels, an imported note
and a route correction. OFF sent the whole archive in one user message;
ON sent Memory.render() from a fresh tree. The 128000-byte main budget
remained unchanged. To exercise merges we lowered only the test compactor
context threshold to 1400 bytes. All four trees built eight leaf summaries
and three background merges each, no extractive fallback. The answer view
had eight leaves, NOT merged main-view summaries. This tests long source
material, not long interactive history or retention after main-view retiling.

Two local adapter errors (missing identity then compat) reproduced before
transport. After correction 76 calls completed without error. Usage ledger
SHA256 86fe9e908fa2e601b7a3b463db429637eca345afa78e1089d6a7c8ea48676af4.
Proxy USD = (input + cache reads + writes + 4 × output) / 100000;
$2 reserve before calls, not an enforced billing limit. Total $3.82085,
actual cost unknown. Totals except median SDK call time:

| arm | calls | uncached input | reads | median ms | proxy USD |
|---|---:|---:|---:|---:|---:|
| leaf |32|129087|0|1955.5|1.34807|
| merge |12|22440|0|3191|0.27784|
| ON first |4|7141|0|1495|0.07221|
| OFF first |4|77713|0|1522|0.77793|
| ON return |4|2273|4992|1644|0.07645|
| OFF return |4|1037|76800|1885.5|0.78217|
| original guide, two calls per case |8|18033|6784|—|0.25373|
| short guide, two calls per case |8|18465|4224|—|0.23245|

Both archive arms returned all four fields exactly in 4/4, no stale route.
Paired median ON minus OFF returning latency −263 ms, excluding 105.143 s
of summed compressor calls across four trees. Including compression the
ON proxy was $1.775 vs $1.560 OFF. No demonstrated net savings.

Guide probe offered only chat_search and zoom over the same built trees.
Both chose zoom(5,1) and returned exact ticket, note attribution and current
route in 4/4. Short saved 266 prompt tokens per request here, but had more
uncached input overall. One easy template cannot establish quality parity
on ambiguous sources, search, incomplete work reports or authority conflicts.
Keep production guide, cache, Clairic and retention unchanged.

## Follow-up: 24-history host comparison — budget hold

All 24 synthetic inputs approved for both arms, no subsampling. No new provider calls. Prior four-history direct SDK pilot extrapolation only: at $10/M input including reads, 24 × 20 returns × (77,837 + 7,265)/4 tokens plus 6 × $1.62591 compression = $111.88. This excludes returning answer outputs, extra probes and history growth. It is neither a lower bound nor an invoice. It exceeds the $100 proxy cap before any climb. No new host pilot, grader approval, plan approval, baseline or candidate. Earlier pilot did not test main-view merges. Resume only after resolving budget; require rendered merge coverage, then reprice from host pilot before baseline. No claim of savings or adoption.

Eric approved a replacement $250 best-effort proxy cap for the host pilot and all-24 baseline only. Include compression, retries and tool calls. Reprice before baseline; no candidate rounds authorized.

## Host pilot protocol (before live calls)

Use the pinned OMP SDK, codex-lb Terra, 24 approved synthetic cases and seed 171. Host split: 12 train / 12 test. Pilot five train cases only, independent of baseline. In each pair alternate the starting arm. Seed 22 records (over 128,000 bytes). ON loads typed sources into the host's active Memory. OFF gets a single source-labelled archive in its in-memory session. These are matched records, not identical encoded history. Drive 19 ACK returns then one exact latest-approval probe with no tools. One pair at a time. System One and external extraction are off in this isolated memory-only test, not production. Keep 512-byte nodes and five tries, one compressor job. Use a 4,096-byte **test** view to induce main-view merges, not a production 128 KB estimate. Reject unmerged probes or missing matched source coverage at the host payload hook; require merged address plus text, not preservation of the answer itself. Check exact trimmed answers including NONE. Errors are not grades. Stop on missing usage, unexpected follow-ups or unresolved attempts. Pilot spends against the same $250 proxy, $10/M input incl. reads + $40/M output. Show alternate read-price sensitivities (10%, 0%) separately at 2/5/10/20. Do not infer billing. No candidate or deployment grant.

Offline 20-return loopback: both arms ran; 0+2 and 6+2 covered records 0 and 6. ACK is a deliberate wrong final answer. No paid requests in the fixture. Pilot execution: `bun .omp/ratchet/turncost/runner.ts pilot --authorized-250`. Do not rerun blindly after errors. Assess the pilot and obtain the content-bound grader and plan approvals before any baseline.

### Progress — 2026-12-13

- [x] Inputs, grader and plan approved by the host. `ratchet('turncost').check('baseline')` returned 24 expected rows. Inputs SHA256 `0589c1e19ef7f4c4468c41ac2aad5112f47f08acff50d8319514764d0bf66765`.
- [x] Five training pilot pairs finished. Both arms 5/5 exact; both 95/95 ACK. 200 main calls and 116 compressor calls (40 leaf, 76 merge, all first attempts), 0 recorded errors. No test traces. Pilot results SHA256 `4de257deb424e7e4ea1c86ec08b66f22997346701fd4ec1ea455f1fb08a21976`. Proxy $33.09418, not a bill. Extrapolation: $158.85 more and about 44 minutes for the baseline. Even using the largest pilot pair for every baseline case projects $192.91 including pilot.
- [x] Baseline completed; originally started under the same cumulative ledger. Do not launch a second process. Use the terminal result, then `python3 .omp/ratchet/turncost/report.py baseline` and host gate. An incomplete run is not a baseline. If interrupted, check for live processes, pending charges and unresolved errors before any resume. Only the ignored ratchet directory has the synthetic cases, executable, receipts and train traces. No candidate authorized.

Pilot sensitivity: across all five pairs, charging reads like inputs put ON behind at 5 returns and ahead at 10. At 10% read price it was still slightly behind at 20 ($4.30 vs $4.24). At zero read price it was further behind ($3.56 vs $2.26). The tested workload feeds 19 short acknowledgements before a single exact answer; it is not a repeated production workload. The scaled view is for merge pressure. Preloaded history, no tools, and synthetic repeated filler also limit transfer. Do not change production defaults from this result.

### Gated baseline — 2026-12-13

Ratchet accepted 24 pairs. Results SHA256 `1b3d08bd325955f9484c701d9e3172a853e11d34155a830ce07592188c1617c0`. Both 24/24 exact, 456/456 ACK, 0 errors; 960 main and 553 compressor requests (1 retry), 2,811,291 compression tokens. Baseline $158.73012 proxy, combined $191.82430. No Terra catalog price. Paired median of per-history median prompt-to-idle times: ON −49 ms; to payload +54.75 ms. Excludes seed setup and background drain. One sample per history.

Cumulative proxy ON/OFF including compression, not invoices:

|Returns|Full read price|10%|Free reads|
|---|---|---|---|
|2|27.35/10.52|13.22/10.20|11.65/10.17|
|5|33.35/26.30|14.82/12.07|12.76/10.49|
|10|39.18/52.74|15.69/15.10|13.08/10.92|
|20|52.62/106.11|17.99/21.25|14.14/11.82|

Stop at baseline. Investigate compression input first; 1 retry is not the main cost here. Keep defaults. No candidate spend or production savings claim.

### Offline baseline attribution

After excluding 116 pilot compressor rows, 553 baseline compressor requests reconcile to 2,811,291 tokens. Merges: 361 calls, 452,715 uncached input, 1,089,024 reads, 23,314 output. Leaves: 192 calls, 680,541 uncached input, 559,616 reads, 6,081 output. No cache writes. Leaves account for 60% of uncached compressor input. Cache reads are not evidence that all such tokens can be removed. First candidate to screen offline: limit optional prior context, preserving the full source and existing authority rules. Do not repeat the rejected host-prompt removal. Check maximum removable bytes before funding a live run. No candidate calls yet.

Eric approved a separate $200 best-effort proxy cap for one matched candidate. Offline screen only, $0 new calls. At the observed minimum input per node type (6,028 leaf, 3,637 merge), holding counts and output fixed, savings would be 311,563/2,811,291 tokens (11.1%), versus 702,823 required. This is a scenario, not a bound: source sizes vary and minima can include context. Retain same-range detail recovery. Do not spend on a context-only candidate without stronger evidence. A compressor-specific prompt would change prefix reuse and needs separate quality and safety review; the historical block-only trial had a stored violation.

v1 preregistration: approvals current, ratchet check v1 passed. 2c34064, experiment-only patch SHA256 64171519b682b17c2cd1f1bf401c2ca2a9f2651458e614822b7cf8abbe3ad854. Independent compressor keeps host instructions and substitutes a fixed 1,036-byte OptChat guide for its normal OptChat block. This is not the earlier arm that removed the host prompt. Main guide untouched. Sacrifices cross-role prefix alignment; not a production change. Two loopback fixtures passed coverage and guide routing. One repetition of frozen 24 pairs, same exact grader, 4,096-byte stress view. Separate v1/spend.jsonl and $200 proxy cap, stop at $187 before a pair, stop on uncertain attempts or stored overs. Do not run a second process or resume without checking ledger and state. Require ratchet keep, ≥25% lower compressor tokens both overall and on test, perfect retention/control. No default change even if successful. Compare discounted reads as sensitivity, not billing.

v1 outcome: ratchet KEEP for research, not deployment. All 24 histories used fewer compressor tokens; 2,811,291 → 2,046,775 (−27.19%), test 1,407,816 → 1,027,850 (−26.99%). Each arm 24/24 exact answers and 456/456 ACK, zero errors and no stored overs observed by v1 guard. Compressor calls 553 → 540, one retry each. Reads fell by 711,680 of 764,516 tokens removed; uncached compressor input 1,133,256 → 1,082,693 (−4.46%). Full, 10% and zero read-price ON proxy through 20 turns: $52.62 → $44.87, $17.99 → $16.53 and $14.14 → $13.38. V1 ON first beat its OFF control at sampled returns 5, 10 and never, respectively. No claim of exact crossover or invoice savings. Main ON pooled per-turn median 1,131 → 1,187.5 ms (not median of history medians); held-out mean prompt-to-idle sum per history 26.324 → 28.499 s, despite passing ratchet. Different run windows; no latency win. Setup separate. V1 proxy ledger $150.97402/$200 across 1,500 calls, reconciled. Actual billing unknown. Results SHA256 f7372351f347cbf95e798763ed0ca885db91f1cb722c09a5cba4217768740faa. Offline: python3 .omp/ratchet/turncost/compare.py. No more candidate spend authorized. Before deployment, independently test attribution, safety, incomplete work, and latency/cache impact with realistic 128 KB tilings and tools. No code merged or default change.

## Board 1065 — offline merge screen

Progress: profile versioned Terra rows and replay completed tree sizes with
both 128000/64000 main and 32000/16000 compressor thresholds. Assume
instant availability, ordered leaves and no restarts. Count parents not
used by either simulated view, not actual avoided calls. Reject demand-only
scheduling if it requires an unbounded burst or cannot preserve both views.
No paid replay, changed defaults, or deployment. Decision log follows.

Decision #1065: reject demand-only merging. Local reproduction:
`python3 .scratch/mergecost/screen.py` (live sizes drift). Four stores with
0.18.0 codex-lb Terra compressor rows before 2026-12-13 15:20 UTC:
965 leaf attempts (85 retries), 2159 merge attempts (763 retries, 760 for
length, 3 for user markers). 14 error rows. Merge retries account for
3,959,244 of 21,355,569 uncached input and 33,692,928 of 132,610,432 read
tokens. At a 0.1 read weight this is 21.2% of input equivalent, not money
or achievable savings. Missing usage counted as zero contribution only.

Replay on full mixed-version contiguous tree prefixes (25,705 leaves):
193/19,105 eligible parents unused, 142/19,001 in stores >1000 leaves.
Eligibility: joined child text exceeds 512 bytes. With no prebuilding,
one append needed 55 newly demanded eligible parents across both views.
Instant replay hides service time; this is not measured latency. coarsen
requires existing parents, so simply disabling enqueueParent can strand
compaction. No live or Clairic calls. Next: offline screen of length retry
chains before any pilot. Do not repeat rejected fixed headroom or trim
stored text. Require paired cache-weighted improvement, no worse latency,
retention, provenance and safety at production settings before adoption.

### #1069 — offline retry screen
Use historical paired 60 merges as exploratory evidence only. Test upper half by input bytes, context bytes and tree level (ties included). Require ≥70% of first overs in ≤50% of tasks in both revisions to pursue targeting. Count repeat misses and small overs (≤16 B); no shortening, truncation, paid calls or tuning. Profile current retry depths independently.

Result: `.scratch/mergecost/retries.py` (local only). Flattened merge input ≥825 UTF-8 bytes selected 30/60 and captured 16/18 and 18/21 first overs on 0.16.8 and .9. Below: 2/30 and 3/30. Context selected 30 with 9/18 and 10/21; level selected 38, over budget. Same tasks, 15 misses shared; 19/20 level ≥3 tasks were large. This is a targeting lead, not independent validation or proof of cause. Current 0.18.0 slice has 1396/565/171/24/3 attempts by depth; second attempts alone represent 75.4% of weighted retry input (reads at 10%). No chain inference. Next: validate prospectively on new merges with numeric-only input/output byte telemetry before testing input-side deduplication of repeated framing, never deleting evidence or changing the 512 B acceptance limit. No paid run or production change.

Validation: freeze >=825 bytes, capture >=70% of first overs in <=50% of merges. Check November historical trials excluding December trial IDs; report both arms, not independent. Prospectively require >=200 first-attempt whole Terra merges across >=3 stores, >=30 overs at 512 bytes. No policy change.

Prospective instrumentation (local only): November base and candidate reused all 60 December sources. No independent replication. scripts/merge-predictor.py takes one active metrics.jsonl per store (same build/window); it counts clean stop whole first Terra merges with a numeric mergeSample, not missing calls as fits. Old worktree rows: 73,854 unmeasured, zero measured. Run once on a fresh fixed cohort after install; check missingness and store/level concentration before interpreting. Threshold and sample floors above. No claims about savings. Local fixture tests and synthetic 21/30 vs 20/30 boundary checks passed.
