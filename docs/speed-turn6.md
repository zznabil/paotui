# Iteration 6: unattended Windows acceptance

**TL;DR:** Five of the seven task families and the primitive run pass on the exact CI native; slow rendering and simultaneous windows MUST NOT ship as verified, because Windows refuses the foreground hand-back.

This turn starts at `c1f981f`. Evidence comes from fresh disposable Windows Sandbox guests driven by owned fixtures. No model, host keyboard, host mouse or host app is involved. Merge, publication and installed-host changes remain gated.

## Build identity

| Item | Value |
| :--- | :--- |
| Source head for the final runs | `d06ff2e`, plus the bench changes committed with this report (verify waits, extra-frame diagnostics) |
| Candidate native | `19.4.9-paotui.3`, `pi_natives.win32-x64.node` SHA256 `f70717a37f111fbb09999ec8211c34739f44c970d61f199eab50068a242b0963` |
| Native source | Release run [49614686515](https://github.com/zznabil/paotui/actions/runs/49614686515) at `77a8271`; run [49625009027](https://github.com/zznabil/paotui/actions/runs/49625009027) at `d06ff2e` rebuilds identical `.node` bytes (patch unchanged) |
| Baseline native | `claude-turn3-stamped.node`, SHA256 `c08a0b127cb486efc9bde550a9ce45ce8a89f4bf36a64900983290d9b21db6f5` |
| Guest | Windows Sandbox, 4 GiB RAM, software graphics; networking, clipboard redirection and vGPU disabled; host i5-13600KF |
| Evidence | [claude-turn6-matrix.json](../test/speed-results/claude-turn6-matrix.json): every case, attempt, failure, timing row and foreground-transition count |

Both profiles run the candidate server. The comparison isolates native changes only.

## Root causes found from actual events

The observer now records every `EVENT_SYSTEM_FOREGROUND` with HWND, PID, class and image. It also samples `GetForegroundWindow` every 2 ms, and every bench call carries epoch start and end times. Correlating the three gives these causes.

| Failure | Evidence | Cause | Fix |
| :--- | :--- | :--- | :--- |
| Intermittent "exact target lost foreground" | Up to 30 transitions per run to `Chrome_RenderWidgetHostHWND`, a `WS_CHILD` of the exact fixture in `msedgewebview2`, each lasting 2–5 ms | Windows briefly reports the embedded WebView2 renderer child as foreground; the native exact-HWND check refused | Native foreground comparisons resolve a child to its root window. Owned popups stay separate targets and are still refused. Native test added |
| Startup refusal (draft, diagram) | All three fixtures took foreground within 180 ms of launch | WinForms `Form.SendToBack` calls `SetWindowPos` without `SWP_NOACTIVATE` | Quiet fixtures use a non-activating `HWND_BOTTOM` call; each startup now shows exactly one activation |
| Every Chromium `set_value` ended `ValueUnconfirmed` | Watcher check `renderer-unidentified-no-renderer-candidates-Idle.exe` | UI Automation reports the web element's `ProcessId` as 0, so the probe looked for renderers under the Idle process | The probe takes the browser process from the element's nearest native host window |
| A cancelled watch still armed the write | `stoppedMs 2510`, `readyMs 2673` | A late `ready` resolved readiness after the startup bound cancelled the watch | A cancelled watch never arms a write. Regression test added and confirmed to fail without the fix |
| Draft verify missed under load | `appeared within 0 ms` | The bench's `verify` steps had no wait | Both profiles' verify steps wait up to 2 s |
| Digit silence check failed | `seq 8 !== 7` | The independent `PrintWindow` capture repaints the window inside the silence window | Silence is checked before the independent capture |

`ValueUnconfirmed` replies now name the failed watcher check and its timings, for example `check: cancelled, stoppedMs 2510, readyMs 2673`.

## Family results

Each case runs five repetitions in a fresh guest. Wall times are in ms. A stopped case keeps its first failing row and does not retry.

| Family | Baseline (pass, p50/p95, warm p50/p95) | Candidate (pass, p50/p95, warm p50/p95) | Status |
| :--- | :--- | :--- | :--- |
| Clock | 5/5, 1600/2737, 1328/1767 | 5/5, 681/1757, 662/1111 | Pass |
| Drawing outline | 5/5, 1589/3505, 1561/1634 | 5/5, 1533/2526, 1469/1798 | Pass |
| Diagram | 5/5, 831/2768, 821/904 | 5/5, 817/1694, 814/1295 | Pass |
| URL queue | 5/5, 1657/2841, 1656/1750 | 5/5, 1562/3275, 1502/1563 | Pass |
| Unsent draft | 5/5, 4035/6724, 3937/4094 | 5/5, 3622/6380, 3470/3655 | Pass on final bench; earlier candidate run 2/5 (verify wait) retained |
| Slow rendering | Stopped, 0/5 | Stopped, 0/5 | Blocked: hand-back refused |
| Simultaneous windows | Stopped, 0/5 (two runs) | Stopped, 0/5 (two runs) | Blocked: hand-back refused |

Cold owned input (focus, type, press in one sequence) takes 1363–1373 ms on the baseline and 965–969 ms on the candidate, n=2 each.

## Primitive results (candidate)

Three runs: one passes, two stop. All three stops are kept in the evidence.

| Check | Passing run | Scope |
| :--- | :--- | :--- |
| First pointer input | 692 ms, one stroke independently verified | n=1 per run; 648–747 ms across runs |
| Throughput | 120 placements verified; call p50/p95 249/324 ms (n=5); 96/111 placements/s | Inside guarded batches, not independent MCP calls |
| Held-drag cancellation | Reply p50/p95 5.9/6.4 ms; held-state cleanup observed p50/p95 7.2/7.8 ms; n=5 | Five pointer-ups seen by the fixture |
| Enter | Step p50/p95 155/156 ms; full focus, type and Enter 462/498 ms; n=5 | Typed into an empty field; no write retry |
| Digit after a fresh frame | 5/5: decision to fresh frame 212–225 ms; pipe 158–221 ms; independent pixels of the count equal the live frame; input counters advance and confirm; no frame during 300 ms silence | Screenshot pixels compared in memory only |
| Mid-lease provider wedge | Hand-back 9.98 s while the provider blocks 15.17 s | See next section |
| Injected Escape | Seen by the independent hook as injected; three active and queued calls cancelled by the host; zero queued placements; nothing held | Not a physical stop |

The two stopped runs:

- **Digit silence:** a frame appeared inside the silence window; fixed above.
- **Enter preparation:** the field took focus, 35 keys were injected, and the field stayed empty. Foreground flipped three times between the WebView2 renderer child and its WinForms host during the type step, so keyboard focus ended on the host. The postcondition stopped the sequence and nothing was replayed. The same miss appeared once in cold queue input. It occurred twice in this turn's runs, intermittently, and remains open.

## Wedged-provider hand-back

The question was whether the 9.98 s hand-back leaves input held. It does not. The observer sampled held keys and buttons every 10 ms from the wedge until the worker unblocked: 922 samples in one run and 890 in another. Nothing was held before, at, or after the hand-back.

The native design guarantees this. The watchdog restores foreground only when nothing is held, and it fences input first. The main fixture's key count stays at 180, the wedged fixture receives only the initial Shift, and the session-wide injected-key count does not change after the wedge. No safety defect was found, so no change was made.

## Blocker: Windows refuses the hand-back after a cross-window takeover

Slow rendering and simultaneous windows both borrow the foreground for a WebView2 window that is not in front, then hand it back. Windows refuses the hand-back in every run. Paotui completes the action, sends nothing further, and replies `FocusRestore: … Windows refused to restore the previous foreground window`. The bench then stops as designed.

The event log shows the refusal precisely. Windows emits a foreground event for the previous window, but the 2 ms sampler never sees `GetForegroundWindow` change; foreground stays on the borrowed window for the whole 500 ms wait.

Two experiments were tried and then reverted, with their evidence kept in `scratch/`:

- Owned fixtures granted the server's process tree permission with `AllowSetForegroundWindow` while they held foreground. The grants succeeded and Windows still refused.
- A bounded re-issue of the hand-back within the same 500 ms budget also failed.

No forced activation, input attachment or synthetic input was used to work around the refusal.

Reproduce with: `PAOTUI_ACCEPTANCE_NATIVE=<native> PAOTUI_ACCEPTANCE_PROFILE=candidate PAOTUI_ACCEPTANCE_FAMILY=slow node test/run-unattended-validation.mjs`.

## Physical and injected stops

Physical Escape was not performed; no operator was present. The injected Escape is identified as injected by an independent low-level hook. The native stop rejects it as a hardware stop by design, and the host cancellations it pairs with are host cancels. Physical-stop logic is covered only by deterministic native tests.

## Checks

| Check | Result |
| :--- | :--- |
| `npm test` (local) | 535/535 |
| Observer tests, cached and uncached PowerShell | 3/3 each |
| Native window tests, including the new child-foreground test | 7 pass, 1 ignored |
| `cargo clippy` on the changed native files | No findings |
| CI on `77a8271` and `d06ff2e` | All five checks pass |

The full 714-test native suite was not run locally, because several tests take foreground. Paotui's CI builds the addon and runs Node tests; it does not execute the full native suite. Selected native tests need a disposable guest when they create windows or input.

Per-process memory and physical-host WGC-versus-poll performance remain unmeasured.
