# Speed iteration 1: measurements

Iteration 1 is historical evidence for `7c9ee84`. See [iteration 2](speed-turn2.md) for the strict-refusal repairs, WGC results and remaining release gates. See [iteration 3](speed-turn3.md) for safe sequence lookups, wedged-window refusal and release preparation. See [iteration 6](speed-turn6.md) for unattended Windows acceptance on the exact release native.

**TL;DR:** One guarded call now replaces 6–26 tool calls on owned fixtures, and fresh frames, deltas, cached lookups and drawing stops meet their targets; takeover dispatch and Chromium writes do not.

## Method

| Item | Value |
| :--- | :--- |
| Baseline | v0.15.0 source at `c2bef51`, exported unchanged, same pinned addon `19.4.9-paotui.2` |
| After | This branch, same addon, same fixtures, same harness |
| Machine | Windows 11 x64, Intel i5-13600KF (20 threads), 32 GiB, Node 24.16.0 |
| Fixtures | Owned WebView2 (Chromium) windows from [speed.html](../test/fixtures/speed.html): URL queue, email-style draft (never sent), drawing pad, slow page (1.5 s load) |
| Harness | [bench-speed.mjs](../test/bench-speed.mjs), [bench-live.mjs](../test/bench-live.mjs), [bench-tick.mjs](../test/bench-tick.mjs), [bench-ab-strokes.mjs](../test/bench-ab-strokes.mjs), [demo-sequence.mjs](../test/demo-sequence.mjs) |
| Raw results | [speed-results](../test/speed-results/) (timings, counts and read-back text only; no pixels) |
| Scope of times | Local MCP round trips. No model or network time is included. Model turns are counted separately. |

Each task was verified by reading the fixture back through accessibility, not by the reply text. Another user application held the foreground throughout; takeover input borrowed the foreground and handed it back. The earlier live slow case in a user application was not repeated.

## Tasks: baseline vs after

Five runs per task. The baseline uses only v0.15.0 tools, one model turn per call. The after flow uses `run_sequence`, `gesture` and `live_*`.

| Task | Success before → after | Model turns | First run (ms) | p50 (ms) | p95 (ms) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| URL queue: enter, add, verify | 4/5 → 5/5 | 6 → 1 | 3621 → 2932 | 3032 → 1699 | 3621 → 2932 |
| Draft: 3 fields, save, verify, never send | 5/5 → 5/5 | 10 → 1 | 8047 → 4085 | 8197 → 3839 | 8262 → 4085 |
| Twelve clock labels | 5/5 → 5/5 | 26 → 2 | 3464 → 3954 | 3644 → 4270 | 4489 → 4616 |
| Freehand outline and fill | 5/5 → 5/5 | 3 → 3 | 2513 → 2429 | 2475 → 2433 | 2513 → 2508 |
| Diagram: 3 boxes, 2 connectors | 5/5 → 5/5 | 6 → 2 | 1946 → 2303 | 1925 → 2312 | 1960 → 2565 |
| Slow page: wait, press | 5/5 → 5/5 | 9 → 2 | 2809 → 2685 | 2820 → 2709 | 2841 → 2762 |
| Two windows at once (queue + draft) | 5/5 → 5/5 | 16 → 2 | 11234 → 5790 | 11357 → 5726 | 13320 → 5790 |

**Misses:** local time for the clock ring and diagram is higher in these separate runs. A paired A/B on one server ([ab-strokes.txt](../test/speed-results/ab-strokes.txt), 4 pairs) shows one warm `gesture` drawing five shapes in 1417–1438 ms against 1578–1654 ms for five `drag` calls, with or without live perception; the first, cold gesture took 2005 ms. Variance between the two separate task runs is larger than that gap. The clock ring is about 600 ms slower at p50 inside one call. The cause is not yet isolated; see [Next](#next).

**Single-call demo:** focus a field, enter a URL, press Add and verify the new list item: 2348 ms in one call, one model turn, in the recorded run ([receipts](../test/speed-results/demo-sequence.json)). Steps: focus 254 ms, enter 1229 ms, press 494 ms (including the 400 ms write re-check hold), verify 69 ms.

## Primitives against targets

| Measure | Result p50 / p95 (n) | Target | Met |
| :--- | :--- | :--- | :--- |
| Cached lookup (`ax_find` `cache: true`) | 5.8 / 7.0 ms (9) vs full search 65 / 73 ms (10) | 10 ms | Yes |
| Delta: change reaches the private pipe after the input reply | 5.7 / 10.1 ms (10) | 16 ms | Yes |
| Fresh frame through MCP after input (`live_frame`) | 5.8 / 10.3 ms (10); one capture averages 20.6 ms | 33 ms | Yes |
| Metadata read of a fresh frame | 0.2 / 0.7 ms (10) | — | — |
| Interruption: drawing stops after a client cancel | 27 / 47 ms (5); held button released 5/5 | 50 ms | Yes |
| Interruption: cancelled call replies | 166 / 171 ms (5) | — | — |
| Dispatch, takeover step in a gesture (Chromium) | 188 ms p50, 199 ms max (24) | 10 ms | No |
| Predictable actions per second (24 placements, takeover) | 5.3 /s | 8–12 /s | No |
| Verified local action (press + read-back) in a sequence | press lookup, send and check about 130 ms (demo step 3, excluding the write re-check hold) | 100 ms | No |
| Visual decision to action | Not measured with a model; local part is a fresh frame (6 ms) plus one step (190–300 ms) | 300 ms | Unknown |

Background pointer input to the WebView2 canvas is refused before sending (`BackgroundUnavailable`, nothing sent), so no background dispatch figure exists for Chromium content.

## Correctness checks

| Check | Result |
| :--- | :--- |
| Stale pixels | `live_frame` fails with `StaleFrame` rather than return pixels confirmed before the last input (unit test with a blocked capture) |
| Window move | New epoch with reason `moved`; the next cached lookup searched again instead of reusing the old ref |
| Process reuse, title change, resize, close | New epoch with reason (unit tests) |
| Overlap | An animating owned window over the watched canvas produced 0 new frames: no leaked pixels |
| Focus theft | 0 of 10 gesture calls left the foreground on the fixture |
| Approvals | A press on "Send" stops with `ApprovalRequired` and sends nothing (unit test) |
| Dialogue change, user moving to another app, Escape, cancel races | Stop before the next step; completed steps are not repeated (unit tests) |

## Small change on an idle window

A sparse capture schedule can miss a small update and leave a planner with stale pixels. To test this, an owned fixture changes one counter digit by itself every 3137 ms. Nothing else on the page moves, and no input is sent. The cadence is not a multiple of the 500 ms idle tick, so changes land at every point of the tick. Timings come from the page clock and are read back through accessibility; the counter text is read back independently ([raw](../test/speed-results/tick-app-change.json)).

| Measure | Result (n) |
| :--- | :--- |
| Changes detected | 36 of 36; counter read back as 37, matching the page log |
| Regions reported outside the counter | 0 |
| Change → capture tick start (observe) | p50 280, p95 407 ms (12) |
| Capture tick (enumerate, capture, decode, diff) | p50 24, p95 25 ms (12) |
| Frame ready → client over the pipe (transport) | p50 0, p95 1 ms (12) |
| Change → client, no reads | p50 305, p95 430 ms (12) |
| `live_frame` 20–200 ms after a change, age unbounded | 7 of 12 stale |
| `live_frame` 20–200 ms after a change, default `maxAgeMs` 100 | 0 of 12 stale; read p50 23, p95 31 ms |

Without the bound, a read counted as fresh if it was confirmed after the last input, so an app-made change could stay hidden for up to one idle tick. `maxAgeMs` now bounds the age, and an older confirmation captures again. The remaining passive delay is the idle schedule. Lowering it trades CPU for detection time.

Model inference was not measured: no model is in this loop. The input-driven half of the same bench (`--only press`: dispatch, app response, observe, capture, transport, verify) was not run. The user was active in another app, Windows refused the focus change, and taking the foreground from an active user is out of bounds. Input-side stages from the earlier run stay as above: delta 5.7 ms and fresh read 5.8 ms after the reply.

## Resource cost (one watched window)

| State | CPU | Working set | Handles | Processes |
| :--- | :--- | :--- | :--- | :--- |
| Server before live perception | 0% | 136 MiB | 578 | 2 |
| Live perception, idle | 5% of one core | 269 MiB | 1152 | 4 |
| Live perception, active input | — | 345 MiB | 1403 | 5 |
| After `live_stop` | — | 206 MiB | 830 | 3 |

`live_stop` closes the capture and preparation workers. The remaining extra process is the input audit worker that any input call starts.

## Capture options

| Option | Background correctness | Freshness | Status |
| :--- | :--- | :--- | :--- |
| Existing window capture (xcap, `PrintWindow`) | Correct under an animating cover in this test; reports `covered` when fully covered | Polled; 20.6 ms per capture including window enumeration | Used |
| Desktop Duplication (DXGI) | Captures only visible screen pixels; covered windows are wrong | Event-driven per output | Rejected for background windows |
| Windows.Graphics.Capture | Composes covered windows; frames arrive by event | Event-driven, no window enumeration per frame | Not measured: the pinned addon has no binding |

## Chromium value writes

Standalone `element_set_value` keeps its 1.5 s revert observation. Each write used to start PowerShell and compile the watcher, about 0.4–0.5 s; a warm host now arms in about 110 ms. Inside `run_sequence`, a write holds for 250 ms in the watcher and is read again at least 400 ms after the write, before the next step that may change it. Writes still take about 1.0–1.3 s, mostly the renderer-response probe and observation.

## Known gaps

- Takeover steps cost about 188 ms each in the native layer (activation, a 120 ms pointer settle and hand-back). JavaScript batching cannot remove this without leaving focus on the target.
- Enter that submits a form in WebView2 waits about 3.4 s in the native key path; pressing the button sends in about 27 ms ([receipts](../test/speed-results/demo-sequence-enter-submit.json)).
- A cancelled call replies after about 166 ms, because the after-input audit capture still runs.
- The input-driven small-change run (`node test/bench-tick.mjs --only press`) is not yet recorded; it needs the foreground free of user activity.
- Windows.Graphics.Capture was not measured. Physical Escape was not pressed in tests; its path is native and unit-tested only through the escape counter.

## Next

1. Agent: add a native batched-takeover lease (one activation and one hand-back per gesture or sequence) and measure actions per second.
2. Agent: bind Windows.Graphics.Capture in the addon and compare freshness, CPU and covered-window correctness with this harness.
3. Agent: run `node test/bench-tick.mjs --only press` when no user is active, and record dispatch and app-response stages.
4. Agent: trace the WebView2 Enter path in the native key chord and the per-label clock cost.
