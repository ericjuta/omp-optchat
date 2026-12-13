# Returning-user cache investigation (Board `goal=warmturn`)

## Protocol before paired replay

Budget: $0. No live generations, provider probes, settings changes or account selection. Use synthetic messages, temporary stores, local sockets and aggregate-only historical evidence. Do not export prompts, keys, account/session identifiers or fingerprints.

- #1012: exercise the extension with enough verbatim records to cross the fixed Responses cuts. Compare consecutive rendered views across a terminal turn. Report the first unequal block (zero-based) and common UTF-8 bytes; test that the entire prior body remains before the new records. This does not test a merge.
- #1014 / #1018: use isolated real OMP SDK sessions and a scripted loopback Codex Responses endpoint. Match OptChat memory-only vs disabled, same model, route, two short warm-up exchanges and immediate next input after idle, no intentional sleep. Repeat each pair twice. Run a user prompt and an idle custom report as separate cases. No children, changing tools, side requests or live gates. Compare within-arm transitions, not different sessions' literal keys or tool sets. Report presence and equality of cache key, session affinity, instructions and tools; distinguish chained deltas from full inputs. Compare history prefixes only for full inputs. Record failures; an absent field is not proof of stability.
- #1016: inspect routing without edits; where available compare aggregate historical routing continuity with the previous assistant. Separate observed behavior from code paths and unknowns.
- #1020 / #1022: stop without a production change unless attribution holds. A shorter serialized history prefix, a full frame, or a changed route alone does not establish a cache miss. Require a failing regression, matched successful live turns with improved cache reads/zero-read rate, latency and cost coverage, no increase in failures or loss of retention/answer quality and green CI before adopting a fix. Scripted tokens, times and costs are not live outcomes. Further paid trials need a separately approved protocol and cap. Keep the 128,000-byte default, retention policy, Clairic default-on and routing unchanged.

## Results and decision, 2026-12-13

**Keep production cache behavior unchanged.** The paired test isolates an effect on WebSocket chaining, not the cause of upstream cache misses. Do not force `previous_response_id` across a changed view: a delta would assume that the provider already holds the new history.

The protocol is in `e0e44bc`. Run `bun test tests/warmturn.test.ts tests/cache-economics.test.ts` for the long view and census controls. Run `bun test tests/host/integration.test.ts -t warmturn` twice for the isolated real-host replay. The host uses an in-memory session, the Codex Responses adapter and a loopback WebSocket, **not** the deployed load balancer. It sends synthetic inputs and receives scripted replies. Each arm starts fresh. Only counts, comparisons and byte offsets leave the fixture.

- Across the fixed cuts at 50k, 80k and 100k characters, an append retained the first three of four blocks. The first change was at the old closing tag after 106,656 UTF-8 bytes. This separate fixture uses 8,192-byte nodes to cross the cuts with few records; the short host replay uses 512-byte nodes. Neither tests a main-view merge.
- SDK 18.10.3, two repeats, all 12 cases passed. Each used one socket. Between the second and third frames the nonempty cache key and session header stayed equal, as did the encoded instructions and tool definitions. On both returning-user **and idle custom** turns, OptChat changed the old closing tag at byte 7,422 of the serialized input array and OMP sent full input. With OptChat off, both sent deltas. The byte count is fixture-specific, not a provider token count.
- Added an exploratory in-turn control after inspecting the previous stop reasons below: issue a scripted tool call instead of completing the second reply. Both arms chained the tool result. This control tests an open turn, not every way a custom message can arrive. OMP's `buildCodexChainedRequestBody` requires a compatible append before sending a delta. Full requests still permit server-side prefix caching.

## Historical cross-check (not paired)

Run the [offline census](cache-economics.md) for 2026-12-11 19:00 to 2026-12-12 19:00 UTC, upper endpoint excluded. `turns.recentCodexLbRootStarts` groups first assistants after user/custom boundaries by the preceding assistant's stop reason in the same root journal. Require the same codex-lb model and 0–300 seconds between journal timestamps. State advances even across inherited rows before deduplication. `warmToZero` means positive previous reads followed by zero on a complete, nonempty prompt. Missing/empty prompts are not misses.

The rerun reconciled 2,632 main calls, 2,127 on codex-lb. Counts are observations, not independent samples.

| Boundary | Previous stop | Complete nonempty | Zero reads | Warm to zero | Token-weighted read share |
| --- | --- | ---: | ---: | ---: | ---: |
| User | stop | 23 | 22 | 20 | 1.80% |
| User | toolUse | 1 | 0 | 0 | 95.29% |
| User | other | 1 | 1 | 0 | 0% |
| Custom | stop | 0 | 0 | 0 | unknown |
| Custom | toolUse | 77 | 0 | 0 | 98.26% |
| Custom | other | 2 | 0 | 0 | 63.77% |

There were also one excluded user and three excluded custom prompts. **There is no historical custom-after-stop control.** The original 3.39% user versus 97.33% custom comparison mixes different stages of a turn. An OptChat usage marker preceded each of the 25 nonempty user starts, but that does not identify the exact outgoing payload. Their recorded system-prompt digests were unchanged from the previous assistant. The historical SDK split is unknown.

Read-only LB cross-check: match successful WebSocket requests on exact model, input plus cached input, output and completion time within 1.5 s of the logged timestamp. Reject ambiguous matches; reuse the same observation only when it is also the next pair's predecessor. Of 49 distinct assistant events, 48 matched, all with equal cached-token counts and at most 93 ms absolute time difference. The missing predecessor had empty usage. All 24 complete pairs retained the logged account and session, including all 20 warm-to-zero transitions. The actual forwarded cache key and upstream cache locality were not logged. Current LB source preserves explicit keys on the normal path; its deployment does not cover these 20 transitions. Do not infer historical wire behavior from current source.

No production cache patch, routing change or paid trial. A separate approved live comparison would need matched terminal turns, real cache usage, failures, latency, retention, answer quality and billing coverage. None of those benefits can be inferred from these scripted responses or the historical data.

## SDK compatibility follow-up

CI discovered that OMP 19.6.0 added audio and video to user and tool-result blocks. A regression fixture reproduced non-image content reaching the image saver. The compatibility fix keeps only not-stored labels for these blocks during text extraction. It does not change the cache policy.

On 19.6.0, the session header uses a hyphen, not an underscore. Base instructions travel in leading developer items, not the top-level field. The test compares them on full frames and reports unknown when a delta omits them. The six loopback cases reproduced the same full-versus-chained split. The new user input first differed at the old closing tag; the custom frame differed earlier because OMP placed its reminder before the view. Do not generalize the pinned SDK's byte offset or reminder layout to other hosts.
