# Offline calibration, 2026-12-16

Run `python3 evals/compressor/calibrate.py PATH...` with one metrics.jsonl per store. Redirect stdout to an ignored local file. Input is numeric v0.19.0 Terra merge telemetry, not chat text. The script does not call a model. Active stores change the cohort. The local panel SHA-256 is `fe1754d0cf3e10a70b02660020eafa32abc657c92a0986d0a8bf3567c17555c2`.

1,210 first attempts: 506 oversized (41.8%). Systematic sample of 48 without reply labels: 23 large (578/1210 observed), 18 level 3+ (452/1210). Median request token **target** 50,334.5 vs 50,433.5 observed. Two synthetic prefix sizes and a synthetic chat approximate context. Repeated components, distinct identifiers, multilingual notes and retention probes stress the benchmark. Density, cache reuse and actual request lengths are not matched measurements. This is not a representative benchmark yet.

507 second attempts vs 214 later attempts. At hypothetical $10/$1/$40 per million input/read/output tokens, second attempts account for $71.38 of $99.93 in retry workload (no writes). These are not charges. Counts are not joined across concurrent attempts. Existing code already retains only one bounded feedback turn. Measure prefix reuse before changing feedback. Never remove the source or attribution.

Proposed control only, pending approval: freeze runner and panel, 48 jobs, maximum five attempts each. Use shipped Memory loop and verify source bytes, level and rendered history. Compare both prefix modes to observed request token targets (median within 20% in each mode); stop on missing accounting, provider errors or cap. Require first overs within 10 percentage points of 41.8% and retries per job within 0.20 of 721/1210. Report cache share separately before any cost comparison. This screens gross mismatch only. No candidate, deployment, private text or quality claim.

## Control 45b1cd6 — reject panel

48 synthetic jobs, 50 calls reconciled against the ledger. Proxy $13.9891 of $100, billing unknown. Input cache-read share 71.7%. Median job 4.83 s. Both median first-request sizes passed: 45,636.5 vs target 48,723 (28 jobs); 120,964 vs 124,355 (20 jobs). The shipped retry loop used synthetic history injected at view encoding, not a full host session. Only 2/48 first replies exceeded 512 bytes (4.2% vs 41.8% observed); 2 retries (0.042/job vs 0.596). Both fail. Matching token counts did not reproduce the failure rate. Do not use this panel to evaluate changes. Next inspect numeric density and repetition locally; no causal or retention conclusion. Approval consumed; no rerun.

### Local repetition screen (offline)

`profile_notes.py PANEL METRICS...` compares synthetic notes with recent sibling texts from stores with eligible metrics. Take the last N parent nodes per store (N = eligible row count), not a join to calls. Greedy nearest unused match by equal level and source bytes within 32. All 48 matched. Original / local / revised means: distinct lowercase token forms per 100 bytes 6.36 / 10.48 / 11.32; numeric or identifier-like forms 3.23 / 1.86 / 1.58; child word-set Jaccard .393 / .121 / .159; zlib/raw .339 / .578 / .531. These are lexical proxies, not facts, retention or causes. The local pool can drift.

`python3 varied_notes.py runs/calibration.json > runs/varied.json` changes only synthetic children and drops the old density flag. Frozen synthetic input required. Output SHA256 c71dd7ae70d0b93ab425021137994436caf88b8c1c130956f628ba3408b95245. Tuned against those aggregates, not an independent validation. Prefix and history remain repetitive. No live run or spend authorized. Check baseline overs and retry gates before testing any candidate.
