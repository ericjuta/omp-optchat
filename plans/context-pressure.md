# Distinguish a growing turn from historical memory (#892)

This living ExecPlan follows `.agent/PLANS.md`. Maintain Progress, Surprises & Discoveries, Decision Log and Outcomes & Retrospective when the work changes.

## Purpose / Big Picture

A small OptChat view does not bound a long tool loop. Give each main or child session an independent, text-free status sample and a warning when OMP reports high usage. Do not change any request or initiate maintenance. The release integration (#896) owns notifications and `/optchat status`.

## Progress

- [x] 2026-12-12 10:42Z: Checked OMP 18.10.3, the main turn boundary, child snapshot admission and the existing compaction hook.
- [x] 2026-12-12 10:46Z: Implemented the observer and checked measurement, failure isolation, warning limits and the lead's initial wiring.
- [x] 2026-12-12 10:49Z: Added a paired offline replay and documented the expected byte counts and limits.
- [x] 2026-12-12 10:48Z: The release lead ran the replay (4 passed, 32 assertions), host diagnostic tests (2 passed), observer tests (7 passed) and no-emit typecheck. Full suites run in CI.

## Surprises & Discoveries

In the pinned `node_modules/@oh-my-pi` packages, `pi-coding-agent/src/extensibility/extensions/types.ts` exposes `getContextUsage()` and `getSystemPrompt()`, not `AgentSession.getContextBreakdown()`. `pi-coding-agent/src/modes/runtime-init.ts` binds these accessors, including for tasks initialized by `src/task/executor.ts`. The extension runner clones messages on each context call. Message identity cannot cache byte sizes across requests.

`pi-coding-agent/src/session/session-stats.ts` can use a prior provider anchor plus local changes, a pending snapshot, or local counts. Its `tokens`, `contextWindow` and `percent` describe host usage, **not** the exact next provider request. `src/session/agent-session.ts` can stamp an assistant with `contextSnapshot.nonMessageTokens` (`pi-ai/src/types.ts`). This is OMP's earlier combined estimate for system parts and tool declarations (`pi-tui/src/status-line/context-usage.ts`), not a live tool-only figure.

OMP need not use this gauge as its compaction trigger. `pi-coding-agent/src/session/session-maintenance.ts` also counts stored history. `pi-agent-core/src/compaction/compaction.ts` takes the larger estimate in `compactionContextTokens`. The stored transcript can be large even when OptChat has already removed older turns from the next request. The manual path in `SessionMaintenance.compact` can disconnect and abort a streaming turn. `ctx.compact()` is not a safe request to schedule maintenance after this hook.

## Decision Log

2026-12-12, implementation: Only OMP's valid used and window counts determine pressure. Bytes remain bytes. No conversion, inferred tool budget, session walk or provider call. A child can carry its parent's frozen view in system text. These measurements overlap and must not be added.

2026-12-12, implementation: Leave early compaction off. An offline replay may apply a proposed open-turn cut only after all dropped records are durable, with a recoverable pointer and a valid retained tool boundary. A pointer to the first record alone does not prove that the rest have reached disk.

2026-12-12, implementation: Warn once on reaching 80%, again at 90% and 95%. A jump uses only the highest band reached. Rearm below 70% or on `reset()`, not on a missing reading, a retry or each new tool result. These are notification thresholds, not a prediction of overflow or suggested host settings. The gap prevents chatter around 80%.

## Outcomes & Retrospective

Before the handoff, `bun test tests/pressure.test.ts` passed 7 tests (94 assertions). `bun test tests/pressure-host.test.ts tests/compaction.test.ts` passed 15 tests (41 assertions). The initial implementation exposed separate readings without changing returned messages. The synthetic comparisons below passed in the four-case replay. They give no basis to enable automation.

## Context and Orientation

`src/index.ts` freezes `memory.render()` before logging a turn. The current turn is the suffix identified by `turnStart`, including a recovery marker after a cut. `src/handoff.ts` publishes a read-only snapshot to an admitted child. Children have no writer or OptChat recovery log for their task. The session's whole transcript is not its current turn.

The main hook passes the UTF-8 size of that render, not the configured budget, current store size or the guide. It passes the original suffix, not the view, rules or prefetch. The attached child passes only its snapshot size and its own context. Without a reliable suffix it reports turn text and prior overhead as unknown. It must not use its parent's pressure or traverse its own history to manufacture a boundary.

## Plan of Work

First, implement `ContextPressure` in `src/pressure.ts` with bounded UTF-8 accounting and independent validation of optional fields. Verify main and child instances with synthetic extension contexts in `tests/pressure.test.ts`. Second, exercise the existing `session_before_compact` answer and reconstruction through `tests/helpers/fake-host.ts` in `tests/pressure-replay.test.ts`. Compare the same synthetic tool loop before and after an earlier cut. Include a case that cannot safely cut and a case where a cut cannot reduce the model input.

## Concrete Steps

For release verification from the repository root with the pinned Bun dependencies, run `bun test tests/pressure.test.ts tests/pressure-host.test.ts tests/pressure-replay.test.ts tests/compaction.test.ts` and `bun run typecheck`. After host integration, run `bun run test`, `bun run test:host`, and `OPTCHAT_SMOKE_OMP=$(command -v omp) bun run smoke`.

## Validation and Acceptance

Warnings must be limited, independent and free of source data. Missing or broken measurements cannot interrupt a turn. Tests must show how the existing recovery marker reaches the next request, whether dropped data is recoverable, and what stays unchanged. Budget: synthetic data, zero external provider calls, $0. No edits to real chats.

## Idempotence and Recovery

Each replay uses a new temporary store and closes it after the test. Rerun the commands after any interruption. No settings, migrations, network access or credentials are needed.

## Artifacts and Notes

### Earlier cut: synthetic comparison

The fake host supplies 82,000 used out of 100,000 at all checkpoints. This scripted reading only exercises the warning path. Neither the trigger nor the proposed cut is inferred from message sizes. The counterfactual is an earlier host offer at that point versus leaving the request intact until a later host decision. `tests/helpers/host-compaction.ts` constructs the proposal. OptChat's existing `session_before_compact` handler answers it. The test rebuilds the next host list only after confirming the cut and, for an in-turn cut, reading each dropped record with `zoom`. The replay does not call `ctx.compact`, simulate a tokenizer, send a request, or change the host settings.

Each fixture uses a temporary store and short synthetic records that fit as leaves without a model call. On a continuing `agent_end`, the real handler waits for its append queue without closing the turn. This gives the replay a known completion barrier. The pressure hook itself has no such guarantee. The examples use ordinary logged records, no hidden reasoning, attachments, background reports, steering or failed tools.

Observed synthetic comparisons, in UTF-8 bytes of **turn text**, not serialized or billed bytes:

- **Older history only:** drop a completed question and answer. The marker stays outside the active suffix. The returned context should be identical, including the frozen view.
- **Long results:** the four-byte task and four 400-byte results give 1,604 bytes. Keep the last assistant call and result together. The marker pointing at record zero is 305 bytes. The reassembled turn should contain 705 bytes, 899 fewer, before any recovery reads. The test checks the original task and all three dropped call/result pairs in the log. The model does not get them verbatim. Rereading the three results alone would add 1,200 text bytes.
- **Short results:** change only the result size to 10 bytes. The same cut changes 44 bytes to 315 bytes, **271 more**. A valid boundary and a durable pointer do not guarantee a smaller request.
- **Incomplete prefix:** expose the task, tool call and result to the synthetic branch but deliver only the first two to the log. The current hook can offer the same recovery pointer even though the result is absent. The replay rejects this offer, keeps the request intact and delivers the delayed append. This deliberately adverse ordering tests a missing guarantee. It is not evidence of production data loss.

`pi-agent-core/src/compaction/compaction.ts` excludes tool results from `findValidCutPoints`. The replay always keeps a complete call/result pair. `tests/compaction.test.ts` covers cancellation without a usable anchor and the repeated in-turn pointer. Neither test suite establishes that a forced maintenance request during an active tool loop would resume correctly.

**Decision: diagnostics only.** A future proposal needs a host-supported noninterrupting boundary, proof that every dropped record is durable and recoverable, preserved tool dependencies and recovery pointers across repeated cuts, and safe abstention on missing evidence. Verify cancellation, retries, concurrent appends, session changes and both classic and rollover paths on real hosts. Compare matched requests for actual overflow, task correctness, rereads and disruption. Account for the fixed view, tool schemas, and the possibility that a child has no recoverable local log. A reduction in this text counter does not establish increased provider capacity, cost savings or better answers.

## Interfaces and Dependencies

Use one `ContextPressure` instance per session. `observe(ctx, viewBytes?, turn?)` returns an optional warning for the caller to notify. `status()` returns the last diagnostic line, if any. `reset()` clears the sample and warning state. Use only public OMP types and Bun's Node-compatible byte counting.

Call `observe` only for admitted, assembled requests. Keep warnings out of prompts, logs, tool definitions and metrics. Use a best-effort UI notification, not a tool message. Reset on a main session change or new chat. Discard a detached child's monitor. `status()` never probes the host again. The observer retains only a fixed-label numeric line and the highest band warned.

The observer reads `getContextUsage()` once per sample. Used and window must be safe integers, used nonnegative and window positive. The displayed percent is the whole percentage from those counts. Remaining is the nonnegative difference, not a reservation for model output. Missing or invalid counts produce unknown capacity and no warning. The system measure sums UTF-8 bytes of the host's prompt strings without separators. The turn measure counts string content, text blocks and summary text, newest messages first. It excludes images, thinking, tool arguments, opaque data, framing and serialization. It uses only the latest visited assistant's combined estimate if present. Neither estimate is subtracted from another value.

Each text scan visits at most 4,096 items and scans at most 1,048,576 UTF-16 code units. A string that exceeds the remaining budget contributes only its length as a lower bound on UTF-8 bytes. `>=` marks a lower bound from either limit. There is no whole-transcript serialization, message cache or timer. OMP still owns the cost of its usage accessor.

Revision: recorded the implemented API, initial checks, expected replay outcomes and verification handoff. Kept the host cut policy unchanged because neither durability nor benefit follows from the pressure sample.
