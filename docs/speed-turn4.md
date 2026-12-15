# Speed iteration 4: complete bulk queries and attended foreground validation

See [iteration 5](speed-turn5.md) for the unattended isolated path, current acceptance constraints and release preparation.

**TL;DR:** Fresh complete native reads are faster without cross-request caching; foreground acceptance awaits an owner-launched session after Windows refused one activation.

## Starting point and ownership

This turn starts at `a3b82d8479ab7c0b91c00c33a3f5a7e33cf05154`, on the existing PR 99 branch. The baseline is Claude's pinned `19.4.9-paotui.3` binary. Only owned source, fixtures and evidence change. No installed-host changes, publication or merge occurs.

One strict activation attempt on a disposable WebView2 fixture fails with Windows foreground lock despite 7,731,906 ms idle and no held input. Its PID and HWND are independently checked, no keyboard/mouse input is sent, and the fixture closes. There are no automatic retries or focus workarounds. [Activation receipt](../test/speed-results/codex-turn4-activation.json).

## Fresh complete queries

The Windows backend builds a new raw-view UI Automation cache for every default query. It reads all properties and patterns used by the existing response, then applies the unchanged traversal and matching rules. This is automatic reuse **inside one fresh request**, scoped to its requested window; it never treats a prior first match or pixels as proof that a second match cannot exist.

The cache stays on the owning COM thread and clears before returning refs. Retained refs use full live elements with only an element-sized cache, so input still reads current properties and does not retain the cached subtree. Missing identities, duplicate provider identities, unsupported cache operations or a snapshot exceeding the existing 5,000-node/64-depth budget fall back to the original walk. A provider can still block during the bulk RPC; caller isolation and the existing response probes remain necessary.

`run_sequence` keeps turn-three full searches. Explicit `within` keeps its current container semantics. Cross-request automatic narrowing is still not enabled: UIA notifications do not prove global absence of new matches.

Ten paired trials per query, one native session and the same settled owned fixture, no foreground input or model calls. Every response field except the ref token matches; refs are independently live. [Final paired results](../test/speed-results/codex-turn4-bulk-final.json).

| Fixture/query | Returned nodes | Original walk p50 / p95 ms | Bulk p50 / p95 ms |
| :--- | ---: | ---: | ---: |
| WinForms, all | 215 | 809 / 872 | 584 / 625 |
| WinForms, buttons | 8 | 784 / 806 | 539 / 562 |
| WebView2, all | 36 | 60 / 74 | 28 / 33 |
| WebView2, buttons | 5 | 57 / 59 | 22 / 23 |
| WebView2, text fields | 3 | 58 / 64 | 23 / 26 |

Raw results contain exact values, first-run and warm distributions, all ten query variants and sample sizes. An accessibility-only name mutation introduces a second `Needle` match while independent decoded captures remain byte-equal. A new query returns both matches; resetting the name returns one again. Foreground stays unchanged. Full fresh reads remain above the 10 ms cached-ref target; no stale shortcut is substituted to claim that target.

## Lease and interruption repairs

An independent native watchdog watches the lease deadline and cancellation generation while the desktop worker can be blocked in a provider. It fences input before attempting restoration, checks both process identities and user/held-input admission, and preserves Windows refusal. Restoration and input delivery share an ordering lock; a packet rechecks cancellation after acquiring it. Held-input releases remain permitted cleanup. The main worker observes the watchdog outcome instead of restoring a second time.

Packets also check the lease deadline and process identity inside long gestures. Gesture lease budgets account for sampled drag duration and explicit waits, with the existing 30 s cap. Cursor restoration uses tracked injected movement rather than an untracked cursor write. Actual foreground restoration under the deliberately wedged provider remains an attended acceptance gate, not an inference from unit tests.

The strict operator profile sets `PAOTUI_STOP_ON_REFUSAL=1`, which disables activation retries and the preferred-input fallback after Windows refuses activation. Default caller policy is unchanged. The profile's regression test requires exactly one attempt and zero legacy input calls.

## Operator session, on demand

The owner can launch [run-owned-validation.cmd](../test/run-owned-validation.cmd) on demand rather than race an agent-started timeout. The local reviewed native build must exist at `.native-build/turn4-final.node`; the launcher does not install or download anything.

1. Owner: launch the CMD file. Its console prints the exact unique queue title, process ID and HWND. Select that window from the taskbar and click **Begin approved Paotui validation**.
2. Owner: release every key and button, then leave mouse and keyboard untouched. The controller verifies identity, foreground, held state and five seconds quiet before any input. Each ready cue lasts up to ten minutes; the owner can launch a fresh session later instead of racing it.
3. Owner: repeat the Begin handoff for the new candidate queue and the final primitives fixture when their distinct ready cues appear. Do not move or resize the fixtures during tests.
4. Owner: only when the final cue explicitly says **PRESS ESCAPE NOW**, press physical Escape once within eighteen seconds. This stage first confirms a real pointer-down in the fixture and queues two input calls; no synthetic Escape is sent.
5. Agent: stop on activity, unexpected focus, Escape, refusal, failed effects or timeout. Preserve partial effects and do not replay them. Teardown closes only the owned fixture processes and native sessions.

The observer records physical-event counters, Escape count, held state and foreground identity; it never records typed text or pointer coordinates. Injected events are distinct from hardware events. Synthetic cancellation tests run before physical Escape and report separately. No new input calls are started after the physical stop.

The primitive session covers independently counted placements, cold pointer input, Enter with read-back, a digit update immediately after a fresh frame and after silence, cancellation during a held drag, and a provider getter that wedges after its responsiveness probe. The wedge case requires the worker to remain blocked while foreground returns independently; an early 500 ms refusal cannot masquerade as watchdog acceptance. The final hardware stage requires the active call and both queued calls to return `UserStopped`, no queued placements and no held input.

## Acceptance state

Background parity, duplicate invalidation and no-input ready-timeout cleanup are recorded. Local checks pass 528 server tests and 53 selected native tests (49 generic AX, one cache-budget/cleanup, one expired-packet and two watchdog tests); these are not a full 713-test native run. All seven foreground families and the foreground primitives remain pending until the owner runs the attended session. Physical Escape cannot be inferred from synthetic cancellation. Model inference and visual decision-to-action latency remain unmeasured. The native asset remains unpublished and the merge/release gates from [turn three](speed-turn3.md) remain in force.
