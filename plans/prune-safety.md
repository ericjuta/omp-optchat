# Prune only a checked, leased OptChat store

This living ExecPlan follows `.agent/PLANS.md`. Keep Progress, Surprises & Discoveries, Decision Log and Outcomes & Retrospective current.

## Purpose / Big Picture

`/optchat prune --delete` must not take a live session's log, an unrelated directory, or a replacement at a previously checked path. The same command without `--delete` must still list old stores, without changing their files. Exercise this only on disposable directories.

## Progress

- [x] (2026-12-12 10:41Z) Read the caller, on-disk format and lease. Baseline `bun run verify:lease`: 32 ok, no failures.
- [x] (2026-12-12 10:46Z) Share the kernel lease and fence delayed openers. A Linux disposable store reported live while held, then closed and removable.
- [x] (2026-12-12 10:46Z) Replace prune discovery and removal with checked operations.
- [x] (2026-12-12 10:51Z) Add disposable two-process tests, include them in macOS CI and document the boundary. The parent reports 14 passing tests (139 assertions), clean types and strict verification 34/0 before the final preflight, rollback and argument-test additions.
- [x] (2026-12-12 10:57Z) Handed final confirmation of the focused tests and the macOS CI run to the lead.
- [x] (2026-12-12 10:58Z) Checked the review baseline on Linux: 16 prune tests passed and `bun run verify:lease` reported 34 ok, no failures.
- [x] (2026-12-12) Implemented the five review changes and added disposable regressions. Handed post-edit validation, including strict lease verification, to the lead.

## Surprises & Discoveries

The original tests wrote `main` as a file and imitated only the Linux socket. `Store.open` creates three stream directories. It opens the root before locking, so a writer can still have a descriptor for a removed or renamed directory. The repository issue lookup did not resolve #888. The assignment supplies the requirements.

The real-process verifier matches exact source lines for both the delayed opener check and the Linux lease key. The probe must not duplicate those anchors. A disposable Bun client connected to a held abstract socket and received `ECONNREFUSED` before the listener started and after it closed.

## Decision Log

- Decision (2026-12-12, implementation): Share `src/store.ts` acquisition and release, not its normal startup. Opening a store for pruning could create directories, change permissions, repair log tails and reclaim images.
- Decision (2026-12-12, implementation): Use a no-replace rename to isolate a candidate before removing checked names relative to open directory descriptors. An inode is the filesystem object identified by its device and file numbers. A pathname alone can change to a different inode after any check. Do not use recursive removal, including at the isolated name.
- Decision (2026-12-12, implementation): Keep the command interface and existing result reasons. Omit candidates that cannot pass inspection. Treat an incomplete removal or failed restoration as an error, not as a success. Only the literal boolean true authorizes deletion.
- Decision (2026-12-12, review): On Linux, list by connecting to the writer socket. A connection means live, `ECONNREFUSED` means free, and other errors or a 250 ms timeout mean skip. This lets a writer start during inspection. On macOS, release the test lock immediately because no equivalent probe exists. Only deletion holds the lease during inspection and removal.
- Decision (2026-12-12, review): Use the later of the UTC archive stamp and the newest modification time for both reporting and eligibility. Renaming a store does not update its modification times.
- Decision (2026-12-12, review): After all checks, move each file without replacement into one new private directory inside the isolated store. Check its identity and metadata there before unlinking. A process with an old stream descriptor can replace a source name after inspection.
- Decision (2026-12-12, review): Identify message zero in the earliest main log for listing and deletion. Read chunks through the first newline, up to 8 MiB, so long records work without an unbounded read. Never report record text.
- Decision (2026-12-12, review): Check the platform, native functions and Linux agent mount identity before candidate inspection. Report an unavailable prerequisite as an error so it cannot look like an empty scan. Skip an uncertain individual candidate.

## Outcomes & Retrospective

Linux listing never reserves the writer lease. macOS listing releases the lock before it reads the first record. Both paths treat the result as a snapshot, not permission to delete later. Deletion holds the real lease without store recovery. The lease covers cooperating local writers in the same lease namespace. The verifier checks a delayed opener, but the model does not prove deletion.

An old stream descriptor is not enough to redirect the final unlink. Prune checks the moved file in the private quarantine and leaves a replacement there on mismatch. A process that opens the private quarantine by path is outside the guarantee. Rollback cannot restore a public name that another process has retaken. In that case the error names the isolated path and prune leaves both directories intact.

## Context and Orientation

`src/index.ts` passes the agent directory, days, delete flag and current path to `pruneStores`. `src/config.ts` derives keyed names from a bounded slug and 16 lowercase hex digits. `src/store.ts` adds UTC archive suffixes, writes streams, and owns the kernel lease (Linux abstract socket or macOS descriptor lock). `src/prune.ts` checks the store layout, age and first message. `src/prune-fs.ts` binds each change to an open directory descriptor, a handle that still identifies the directory after a rename.

## Plan of Work

Before discovery, load the native functions and check the Linux agent mount identity. A mount identity distinguishes separate mounts even when they share the same device number. Refuse a child on a different mount. Match generated names and check the complete store layout without recovery. Include the archive stamp in each age check.

For listing, probe the writer and validate the pinned directory without holding a lease. For removal, acquire the writer lease on the existing descriptor and retain it through the final directory removal. Both paths require a valid first message with ID zero. Recheck the parent, store, current directory, layout and age before isolation.

Move the selected directory to a unique sibling name. Recheck the full list of files and directories there. Create a private directory with mode `0700` inside that isolated root. Move each checked file to a fresh name in it without replacing an existing entry. Open and compare the moved file with the original metadata before unlinking it. Remove only empty directories.

## Concrete Steps

The lead owns post-edit verification. From the repository root, run `bun run typecheck`, `bun test tests/prune.test.ts` and `bun run verify:lease --strict`. Expect zero failures. CI runs the full repository gates and repeats the real-process checks and prune suite on macOS.

## Validation and Acceptance

An old closed store and an exact archive disappear only with deletion requested. Live, current, changed, fresh and malformed candidates survive. An opener paused after opening the root cannot resume recovery in a moved directory. A replacement at the public name survives removal of the old inode. Listing leaves torn logs and staging files intact.

The new tests in `tests/prune.test.ts` start a writer during listing and substitute a log immediately before the quarantine move. Expect the writer to open and the substitute to survive. A new archive of an old store must not appear at 30 days. A long first message must pass, but a first newline beyond 8 MiB must fail. On Linux, expect a child mount mismatch to prevent all unlinks, an unknown probe to omit one candidate and an unreadable agent mount to reject the scan.

## Idempotence and Recovery

Tests allocate and remove only their own temporary roots. If validation fails before quarantine creation, try to restore the public name without replacing anything. After quarantine creation, stop on any failure and report the isolated location. Never retry recursively. Inspect any remainder manually before recovery.

## Artifacts and Notes

Baseline: `32 ok, 0 open findings, 0 failed`. No live agent stores are test fixtures.

## Interfaces and Dependencies

Keep `storeRoots`, `findStores` and `pruneStores` and the command report compatible. Use Bun's existing native interface (`bun:ffi`) for descriptor-relative filesystem calls. No new packages.

Revision: Recorded the implementation, limits of the isolation step, focused evidence and final validation handoff.

Revision (2026-12-12): Recorded the independent review changes, the private quarantine boundary and the lead's verification handoff. The reported test and verifier counts precede these changes.
