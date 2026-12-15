# Speed iteration 2: strict input and event-driven capture

**TL;DR:** WGC cuts passive detection latency, but safe cold input remains blocked by Windows foreground refusal, so this branch is not release-accepted.

## Scope and provenance

Windows 11 x64, i5-13600KF, 32 GiB, Node 24.16.0. The only application surfaces are disposable local WebView2 fixtures. No model runs in these measurements. `turns` estimates planner turns from tool grouping; it does not measure inference.

The serial comparison exports `c2bef51` and `7c9ee84` unchanged. Every arm uses the same current fixture and MCP harness, non-activating host windows, and [window-only native adapter](../test/bench-native.cjs). The adapter rejects display capture, including historical audit fallback. No plugin installation, release or upstream publication changes. Native hashes are recorded in the [comparison manifest](../test/speed-results/codex-comparison-manifest.json).

## Comparable task results

Five runs per task, local MCP wall time. These medians include the first run; raw files also separate first and warm p50/p95. The last column reports availability, never refusal time as task speed.

| Task | v0.15.0 p50 ms, success | Claude head p50 ms, success | Final strict path |
| :--- | ---: | ---: | :--- |
| URL queue | 2784, 5/5 | 1734, 5/5 | Foreground refused |
| Unsent draft | 7780, 5/5 | 3934, 5/5 | Foreground refused |
| Twelve clock labels | 3623, 5/5 | 4151, 5/5 | Foreground refused |
| Outline and fill | 2463, 5/5 | 2435, 5/5 | Foreground refused |
| Diagram | 1913, 5/5 | 2388, 5/5 | Foreground refused |
| Slow render | 2911, 5/5 | 2759, 5/5 | Foreground refused |
| Two windows | 10563, 5/5 | 5586, 5/5 | Foreground refused |

Sources: [baseline](../test/speed-results/codex-baseline-c2bef51.json), [Claude](../test/speed-results/codex-first-turn-7c9ee84.json), [strict candidate](../test/speed-results/codex-strict-candidate.json). All seven final task families fail safely before foreground input; they are not accepted task completions.

## Measured capture improvements

| Check | Before | Current observation |
| :--- | :--- | :--- |
| Passive digit change → client | p50 305, p95 430 ms, n=12 | p50 7, p95 9 ms, n=6 |
| Passive capture scheduling delay | p50 280 ms | p50 3.7 ms |
| Digit changes detected | 36/36 | 18/18, final counter and log both 19 |
| Default age-bound reads stale | 0/12 | 0/6 |
| Explicit cached lookup | 5.8 / 7.0 ms p50/p95, n=9 | 2.6 / 2.8 ms, n=9 |
| Full lookup | 65 / 73 ms, n=10 | 60 / 66 ms, n=10 |

Current passive and lookup evidence: [passive head](../test/speed-results/codex-passive-head.json), [background head](../test/speed-results/codex-background-head.json). The counter changes only one digit on an otherwise idle page. No unrelated changed regions occur. These are local timings, with no inference claim.

The native binding is practical inside the existing pinned dependency patch: no separate upstream change is required. It uses `GraphicsCaptureItem`, a free-threaded frame pool, a D3D11 staging texture, bounded latest-frame storage and retained last-change pixels. DXGI desktop duplication still cannot recover occluded window content.

[Capture parity on the final native build](../test/speed-results/codex-capture-final-head.json) compares 622×392 captures. The interior client region matches exactly, excluding 10-pixel side/bottom margins and the top 40 pixels; 2082 other pixels differ between APIs. An animating owned cover changes zero target pixels in either backend. Foreground stays unchanged. PrintWindow takes p50 8.4, p95 11.6 ms across 10 native calls; WGC's first frame arrives in 8.7 ms, n=1. These are native calls, not MCP timings. The earlier seven-pixel crop error is preserved in the exploratory capture receipt and repaired by recognising an already border-trimmed WGC surface.

## Verified repairs

| Surface | Repair and check |
| :--- | :--- |
| Batch activation refusal | Retries remain on the strict native batch route. They cannot downgrade to advisory single-step takeover. Regression checks three proven-unsent attempts and zero legacy clicks. |
| Bounded lease | One activation and hand-back, HWND/PID and geometry checks per action, cancellation checks, held-input cleanup and a 30 s native maximum. Expiry or interruption leaves a failure fence until explicit end; a later request cannot silently resume ordinary input. |
| Human priority | Cleanup leaves focus and pointer untouched after human activity. Sequence activation failure stops before dispatch. Restoration failures remain visible in receipts. |
| Older addons | Guarded foreground tools refuse missing batch/lease support instead of falling back to advisory input. Background operations retain their route. |
| Freshness | Input generations supplement timestamps. A late WGC callback cannot prove post-action ordering; a synchronous post-input capture supplies that barrier. `maxAgeMs: 0` requires capture starting after the read request. |
| Single update then silence | Tests cover an immediate one-pixel update after a fresh frame and WGC retaining changed pixels behind an unchanged callback. Silence never supplies causal confirmation. |
| Resource cleanup | `live_stop` uses the existing capture session and waits for worker cleanup. It cannot reopen a worker during shutdown. Unauthenticated pipe clients and their timers close too. |
| Preparation scope | Focus comes only from the watched window's scoped control reads; preparation never reads the globally focused element in another app. |
| Pipe bounds | Token authentication remains mandatory; oversized headers and handshake buffers fail before unbounded buffering. Slow clients retain only the newest pending frame. |
| Default lookup semantics | A newly higher-ranked match and same-title replacement process still force full default search. Point validation cannot prove global uniqueness. |

`ax_find` does **not** automatically scope default searches. `within` explicitly scopes traversal; `cache: true` opts into validated ref reuse, and sequences use that cache internally. Automatic reuse preserving full search semantics remains unfinished: it needs reliable provider revisions covering structure and searchable properties, not just pixel epochs. The unsafe automatic shortcut is not enabled.

The value watcher replaces routine WMI discovery with Toolhelp enumeration and limited process queries, retaining permission refusals and the fallback. Observation and renderer-response checks remain. Chromium writes still cost about 0.9–1.0 s in the exploratory receipts; this does not meet 100 ms. Enter still measured 3636 ms before the strict refusal repair; the final check stops before focus and does not establish an Enter improvement.

[Actual background guard checks](../test/speed-results/codex-background-guards-final.json) use two non-activating WinForms processes with the same title. Fixture-owned state files independently confirm approval denial, disabled and ambiguous controls, a permitted local fake-Send counter, postconditions, divergence and cancellation without replay. The second process and original foreground remain untouched. Cancelling a one-second sequence pause initially replies after [1008 ms](../test/speed-results/codex-background-guards.json), n=1. The repaired pause replies at p50 14.9, p95 15.4 ms, n=5; no later action occurs in any trial.

[Background-only cleanup on the final code](../test/speed-results/codex-background-head.json) returns from four server processes to the original two after `live_stop`. Working set returns from 332.2 to 151.3 MiB and handles from 1846 to 595. This verifies resource release without foreground input; idle capture/preparation costs 5.3% of one core in this sample.

Lease deadlines are checked between native operations and while the worker is idle. A blocked UI Automation provider can still delay native restoration; a hard wall-clock hand-back bound under a wedged provider is not established. This remains a release gate alongside foreground handoff and physical Escape evidence.

## Exploratory results are not acceptance

Before the refusal downgrade was repaired, warm native batches completed 24/24 independently counted placements, reporting 83 actions/s and 4.2 ms median native step time. Clock and diagram medians dropped substantially, but cold clock runs lost a label. A 75 ms inter-step trial still lost the first label and was rejected. These receipts remain as diagnostic evidence; their speed does not establish safe predictable cold throughput.

The same exploratory live run records cancellation reply p50 15, p95 17 ms with buttons released 5/5. Changed pixels can arrive around 93 ms after cancellation, so the visual-stop 50 ms goal remains unproven. Worker counts fall from five during activity to three after stop, matching the baseline plus the audit worker. Strict final input-dependent checks remain unavailable.

## Remaining release gates

Local checks pass: 522 server tests, 10 selected native regressions, the native addon build, manifest/pin checks and the installed Claude plugin validator. The native regressions cover the expired-lease fence, retained digit pixels, short-send cleanup, cancellation and admission races. Physical Escape and a wedged UIA provider remain separate live gates.

1. Agent: obtain owner permission and an owned foreground handoff before any further foreground input. Re-run all seven task families on this exact head and require independent complete effects.
2. Agent: re-run cold and warm clock, 24-placement throughput, Enter, verified actions, cancellation races and input-driven digit latency. Require no missing label or digit, no replay and no focus theft.
3. Agent: obtain physical Escape evidence; unit escape counters do not establish a physical key test. Inference and visual decision-to-action latency remain unmeasured.
4. Agent: finish automatic AX reuse with complete search semantics, or keep full default searches and explicitly revise that performance acceptance goal with the owner.
5. Agent: require native/server tests and PR archive validation on the final head, then resolve the native distribution/version promotion before merge or release. Source installs still request the published `19.4.9-paotui.2` asset; this turn publishes no replacement.

Safe handoff procedure: the owner selects the disposable fixture from the taskbar, confirms its title/PID, releases all keys and buttons, then leaves it untouched. Wait for the normal five-second quiet period. Start with one guarded owned action and independently read its effect. Stop on Escape, user activity, identity change or refusal; do not change foreground-lock settings, attach input threads to force activation, send synthetic activation keys, or raise unrelated windows. The benchmark's non-activating fixtures MUST NOT be activated without that approval.
