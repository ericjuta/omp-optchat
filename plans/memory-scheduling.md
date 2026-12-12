# Schedule the missing summaries a turn needs (#890)

This living ExecPlan follows `.agent/PLANS.md`. Maintain Progress, Surprises & Discoveries, Decision Log and Outcomes & Retrospective as the work changes.

## Purpose / Big Picture

A turn needs a summary for each message (a leaf). It need not wait for summaries of adjacent ranges (merges). Let waiting turns use the next available slots for leaves, without starving merges. After a provider outage, test a small number of requests before restoring the full load. The host must be able to check readiness without reading the log and receive a notification when the view commit for the last missing leaf succeeds.

## Progress

- [x] 2026-12-12 10:41Z: Traced scheduling, retry, and cancellation in `src/memory.ts` and the controlled provider in `tests/memory.test.ts`.
- [x] 2026-12-12 10:44Z: Split mixed work and expose readiness and the transition notification. An early focused run found a regression in when local failure ends a wait.
- [x] 2026-12-12 10:49Z: Allow independent leaves to finish, implement the recovery stages, and add deterministic mixed-work and recovery replay cases.
- [x] 2026-12-12 10:48Z: Lead ran the focused memory file, refusal checks and host timeout case. Full suites run in CI.
- [x] 2026-12-12 11:01Z: Separated saving a tree node from committing its view. Added one- and two-message regressions for a failed background commit.

## Surprises & Discoveries

`Memory.settle` calls `pump` before it registers a waiter. A restored store can already have a queue of merges because the constructor discovers eligible parents before the first pump admits leaves. Looking at existing waiters alone during that first pump would miss the caller.

An initial implementation used the readiness state to finish every wait. The existing cancellation test showed why that is not sufficient: one leaf can be parked after an abort while another is finishing. Readiness can already report a local failure, but `settle` must still allow the other leaf to finish.

2026-12-12: A failed `saveView` left the same leaf counted as both built and failed. One message could appear ready without `onReady`. With two failed leaves but only one counted as unfinished, `settle` could wait with no jobs running.

## Decision Log

- Decision: Count saved leaves during the existing startup pass and at each leaf save. `first` already tracks the first gap. The admission window counts at most eight unbuilt leaves, so it cannot measure a longer or sparse backlog. 2026-12-12, implementation.
- Decision: Use separate first-in, first-out queues. Allow one admission window of leaves ahead of a waiting merge during a turn. Preserve the limit on admitted leaves and never interrupt running work. 2026-12-12, implementation.
- Decision: Require one successful probe, then two and four successful provider calls at their respective limits. Cap each step at the configured jobs limit. Free nodes cannot demonstrate provider recovery. Keep the delay calculation, probe isolation and cancellation intact. 2026-12-12, implementation.
- Decision: Alternate the two queues when no turn waits. While a turn waits, allow up to eight leaf starts per merge when both queues have work. Do not charge the burst for starts with no competing merge. Only an unfinished leaf can block readiness. 2026-12-12, implementation.
- Decision: Report zero capacity during a timed pause. A request sent under a smaller limit cannot count towards the next stage, and a response from before a pause cannot serve as its probe. 2026-12-12, implementation.
- Decision: Count a leaf as built and release its admission slot only after its view commit succeeds. Keep the saved node and retry the view on the next append. This keeps failed leaves in the unfinished count without rewriting the tree. 2026-12-12, review fix.

## Outcomes & Retrospective

The scheduler, snapshot and optional observer are in `src/memory.ts`. The replay cases use the existing clock and provider in `tests/memory.test.ts`. After the cancellation fix, `bun test tests/memory.test.ts` passed 114 tests, including the ramp and mixed-queue replays. The six refusal tests passed twice, including the session switch. These tests do not measure live latency or avoided refusals.

The view failure cases cover both existing waiters and callers that arrive after the last job stops. They distinguish a saved leaf that needs only a view commit from a missing leaf that still needs compression.

## Context and Orientation

`src/memory.ts` owns the in-process scheduler. The durable `Store` holds messages numbered from zero and tree nodes indexed by level and position. Level zero identifies a leaf. A parent needs both children before it can enter the queue. `pump` starts jobs up to the concurrency limit. Each job may make several compressor requests. `settle` waits for all leaves, not a complete tree. A provider error pauses dispatch until a timer fires. A local error parks that node until the next append.

## Plan of Work

First, register waits before dispatch and bound priority when both queues have work. Add `Memory.readiness()` and `MemoryOptions.onReady` around existing leaf accounting and the durable view commit. Check sparse restored messages, mixed work with one and two slots, and a local failure that subsequently recovers. Second, change the provider success path to increase capacity in steps. Replay a failed recovery with an older request still running.

## Concrete Steps

Run from the repository root with the installed Bun dependencies. For focused validation use `bun test tests/memory.test.ts`. For integration run `bun run typecheck`, `bun run test`, `bun run test:host`, then `OPTCHAT_SMOKE_OMP=$(command -v omp) bun run smoke`. All must exit zero. The smoke uses a loopback provider.

## Validation and Acceptance

Drive the test `Model` by resolving or rejecting individual requests. Advance the `BackoffClock` explicitly instead of sleeping. Compare the order of leaf and merge starts and the observed concurrency at each stage. The first dispatch for a waiting turn must select a leaf even if merges were queued first. Verify the callback runs once per transition, not on an already complete store or a merge. A late reply must not bypass the next pause. Existing retry-hint, shutdown and cancellation tests must pass unchanged.

With one job and one or two short messages, fail the first background `saveView` once. After independent leaves finish, expect `local-failure` and `settle()` to resolve false without a timer. Append another message. Expect `settle()` to resolve true and `onReady` to fire once after the complete view commits.

## Idempotence and Recovery

Use the test helpers' temporary stores. No migration, production log edit, provider credentials or external provider calls are required. Each run creates independent state and can be repeated after a failure.

## Artifacts and Notes

Expected recovery limits with eight jobs: pause (0), probe (1), 2, 4, 8. A new provider failure restarts at pause, not at the previous limit.

Early focused run before the final edits:

    bun test tests/memory.test.ts tests/memory-endpoint.test.ts
    114 pass, 1 fail: abort and ordinary stop do not pause the scheduler

## Interfaces and Dependencies

`Memory.readiness()` returns `state` (`ready`, `catching-up`, `provider-unavailable`, or `local-failure`), `missingLeaves`, `queuedMerges`, optional zero-based `oldestMissing`, and `capacity`. Keep `Memory.status()` unchanged. `MemoryOptions.onReady?: () => void` is an optional observer. No new dependencies.

Revision: recorded the independent-leaf drain requirement from the early run and handed verification of the final edits to the lead.

Revision: distinguished saved nodes from committed leaves so a failed view write cannot leave a turn waiting for work that needs a new append.
