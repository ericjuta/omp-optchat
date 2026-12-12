# Measure cache use and turn economics offline (#942)

## Purpose and context

Compare `codex-lb` with other providers without opening a live store or making a model call. OMP journals contain main assistant requests and auxiliary `model_usage` events. OptChat writes compressor attempts and judgment batches to `metrics.jsonl`. A request is not a whole user turn. Compare the first request after a user or custom message with later requests in that turn.

## Progress

- [x] 2026-12-12: Check the journal format, metric writers and fork layout.
- [x] 2026-12-12: Implement the streaming reader and fixed-label report in `scripts/cache-economics.ts`.
- [x] 2026-12-12: Check synthetic fixtures and run a read-only recent census. Budget and actual use: zero provider calls.

## Surprises & Discoveries

`src/index.ts` writes the compressor model as `provider/id`. An unqualified model cannot establish the route. `src/system1/gates.ts` includes failed judgments in both calls and unknown cost. The host journal can omit cached judgments. Bun's line reader splits valid JSON strings at Unicode line and paragraph separators. Framing on LF instead removed three spurious parse errors in the census.

## Decision Log

Use the foreground cache hook's exact `codex-lb` comparison. Keep missing routes separate. Do not infer the provider from a model name. A journal records host usage, not necessarily a request with OptChat active. The report groups by a fixed vocabulary. It never prints file names, IDs, arbitrary model or purpose names, message content, or provider errors.

Count main assistant rows, including errors and aborts. Use `message.role=user`, `message.role=custom` and `custom_message` as observed turn starts, not tool results or `custom` metadata. Track first and subsequent assistant requests in file order. Mark requests without an in-window start as unanchored. Keep child usage separate when the directory has a sibling parent file with the `.jsonl` suffix. This is a layout heuristic, not proof of interactive use.

Count compressor retries by attempt number, not adjacency. Use judgment metrics when available, otherwise use the four OptChat journal purposes. Never add these two sources. Other auxiliary calls are separate from the main + compressor + judgment subtotal. Metric timestamps refer to completion or batch flush, not necessarily the originating turn. Divide window totals by all observed starts, including starts with no reply. These are workload ratios, not matched charges per turn.

## Plan of work and interfaces

`scripts/cache-economics.ts` exports `economics({sessions, metrics, since, until})` and a Bun CLI. Pass a UTC half-open interval and at least one explicit input. Repeat `--sessions` for journal files or directories (recursive, excluding `changes.jsonl`). Repeat `--metrics` for individual files or stores containing `metrics.jsonl`. Do not pass a store as a session directory. The CLI uses event time, not file modification time. It fails on missing explicit inputs and reports skipped rows separately.

The reader processes one file at a time. Memory scales with input paths, the longest line and in-window event keys, not the full text of the journals. Real paths suppress repeated files. A set of `(timestamp, id)` keys suppresses inherited session events across forks. Events without IDs still count and have a separate counter. The reader does not join metrics to journal events by nearby timestamps.

## Concrete steps and validation

From the repository root, replace the two example input paths with the paths to read:

    bun scripts/cache-economics.ts --since 2026-12-11T19:00:00Z --until 2026-12-12T19:00:00Z \
      --sessions /path/to/session-journals --metrics /path/to/store
    bun test tests/cache-economics.test.ts

Expect aggregate JSON on success, or a generic diagnostic and nonzero exit on failure. The focused tests check window bounds, nested files, copied history, Unicode framing, unknown usage, retries, overlapping judgment sources, unchanged inputs and output privacy. The run passed all four tests (51 assertions). Repeating the command only reads the selected inputs; live append-only files can change between runs.

## Outcomes and limitations

The 24-hour window above ends before this audit. The census selected 75 session files last modified at or after the lower bound, including 54 children, plus 85 metric sinks. The modification-time prefilter was external to the CLI and assumes append-only journals. Both streams had zero malformed lines. There were 11,854 undated metric rows across all files; their window membership is unknown.

Of 2,632 main requests, 2,127 used `codex-lb` and 505 used other providers. Their cache-read shares were 89.49% and 96.93%. For `codex-lb`, first requests had 61.10% (300 requests) versus 94.76% for continuations (1,827). The comparison is unpaired: 1,285 `codex-lb` requests were children, versus 29 on other routes. Share means summed reads divided by summed input + cache reads + cache writes on complete nonempty prompts. It is not a hit probability or proof of avoidable misses.

The window had 129 user and 300 custom starts. Per start, it had 6.14 main requests, 13.59 compressor attempts and 4.40 judgments. All 5,828 compressor attempts used `codex-lb`; 1,471 were retries. Judgment metrics recorded 1,887 calls and $0.8462 reported. The journal recorded 1,837 and $0.8170. Only the metric figure contributes to the subtotal. The streams may differ in coverage, batching, failures and answer-cache use.

The reported subtotal was $57.6383 ($0.13435 per observed start). No included call lacked a numeric cost, but every `codex-lb` main request and compressor attempt reported zero. A zero report does not establish free service. Actual billing, unlogged calls and savings are unknown. Judgment batches lack provider and cache fields. Missing numeric fields have coverage counters; undefined ratios are null.
