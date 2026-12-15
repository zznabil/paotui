# Windows focus admission and acceptance, turn 7

This turn starts at `2646f24e5df3475a06a0905672d2f5ee2bded01e` on PR 99.
All input stays inside disposable Windows Sandbox guests. No host input, installed-host
changes, merge, publication, foreground-lock setting changes or forced activation occur.
The manual launcher remains available. Hardware Escape evidence is still required by
the release gates in [turn 2](speed-turn2.md) and [turn 3](speed-turn3.md).

## Product change

`run_sequence` accepts `requireForeground: true`. The native admission checks the exact
current foreground HWND/PID atomically and refuses a background target before activation
or input. It never substitutes ordinary borrowing when the native feature is unavailable.
It also refuses implicit replacement of another lease. When no window was borrowed,
cleanup releases owned held input and leaves a subsequently foreground window alone.
This is a safe product option for callers that can work in the current window; it does
not claim that arbitrary applications will cooperate with hand-back.

Typing now confirms the exact global UIA focused element twice, with native keyboard
recipient checks for hosted web fields. Already correct focus avoids redundant SetFocus;
host-form keyboard focus alone does not qualify. Each focus mutation rechecks scoped
admission after potentially expensive provider reads. Keyboard dispatch requires focus,
identity and cancellation checks after taking the input lock. Refusal never becomes an
advisory success and uncertain input is never replayed.

Three new server tests exercise current-only admission, an older addon without the feature,
and the race between the server check and native admission. The native selected tests run
inside a disposable guest rather than taking foreground on the host.

## Foreground refusal diagnosis

The requested original slow reproduction fails after its one action completes, at hand-back.
The previous queue process owns a different root HWND from the borrowed slow process.
The observer sees a foreground event for the previous window, but the 2 ms sampler and
native GetForegroundWindow still report the borrowed root throughout the bounded wait.
An event is not proof that activation succeeded.

The opt-in `PAOTUI_NATIVE_FOREGROUND_TRACE` records caller PID/TID, requested and actual
root HWND/PID, keyboard recipient, SetForegroundWindow result and the effective Windows
foreground lock timeout. A later trial reads `2147483647` ms for that timeout. Initial
activation succeeds; a return about 102 ms later from the same native process is refused.
The grant is not a durable right spanning the injected input. This policy was only read.
Root versus hosted child identity remains distinct; no popup acquires input permission
merely by belonging to an owned root.

Two bounded trials were rejected: draining the message queue with read-only WM_NULL, and
using the independent watchdog as the sole normal return caller. Neither fixes the actual
Windows refusal. Both changes were reverted; [trial receipts](../test/speed-results/codex-turn7-trials.json)
retain failures, native traces and independently sampled foreground ownership.

The separate cooperative fixture trial calls ordinary SetForegroundWindow once from the
currently foreground owned fixture, after its effect is independently confirmed. Its first
return succeeds, while the next unrelated target activation is refused before input. This
proves a supported cooperative return can work, not that production applications cooperate.
The real cross-window slow and simultaneous-window cases remain unchanged and fail closed.

Current-only admission has independent positive and negative guest receipts:
[five queue repetitions](../test/speed-results/codex-turn7-current-positive.json) pass with
zero native activation requests; the [background slow target](../test/speed-results/codex-turn7-current-negative.json)
refuses with zero activation requests and zero injected keys. Neither replaces the borrowing tests.

## Paired family measurements

The [complete local-build matrix](../test/speed-results/codex-turn7-local-matrix.json)
attempts all seven families in fresh guests for both native profiles, retaining every failure.
Both profiles use the candidate server, so this compares native payloads rather than complete
historical servers. It is not a new v0.15.0 full-server comparison. Model calls are zero;
planner-turn counts are estimates, separate from recorded MCP calls.

Baseline native SHA256 is `c08a0b127cb486efc9bde550a9ce45ce8a89f4bf36a64900983290d9b21db6f5`.
The first matrix candidate is the local `f896c01` build, SHA256
`18bc49007d10bf510ff563a9a14fb2e76490ee9f40dff06ea7903106be24c6e1`.
The trace serialization repair changes diagnostic bytes afterwards, not input admission.
Each receipt records source and fixture hashes. Guests use Windows 11 x64, 4 GiB RAM,
20 logical CPUs, software graphics, Node 24.16.0 and WebView2 SDK 1.0.3719.77.

| Family | Baseline success, p50/p95 ms | Candidate success, p50/p95 ms |
| :--- | :--- | :--- |
| Clock | 5/5, 1652/2321 | 5/5, 730/1995 |
| Drawing/outline | 5/5, 1599/3611 | 5/5, 1531/3065 |
| Diagram | 5/5, 874/2677 | 5/5, 816/2112 |
| URL queue | 5/5, 1781/3059 | 5/5, 1599/3371 |
| Unsent draft | 2 successes in 3 attempts | 1 success in 2 attempts |
| Slow rendering | 0 successes in 1 attempt | 0 successes in 1 attempt |
| Simultaneous windows | 0 successes in 1 attempt | 0 successes in 1 attempt |

Five repetitions are planned per case; stopped cases do not count unattempted repetitions
as failed actions. First/warm distributions, samples, MCP timings, effects and stop errors
are in the JSON. Draft failures are `ValueUnconfirmed`, including renderer identification
that cannot establish quiet-after response. Independent readback is retained; no second write
is sent. Slow/parallel actions complete but hand-back refuses. These remain acceptance failures.
No missing label occurs in the five candidate clock repetitions. This small sample cannot
establish universal focus reliability. Process memory and physical-host capture comparison
are not newly measured in this turn.

The retained draft failure leads to a bounded watcher repair: a synchronous UIA hit test can
consume the pre-observation clock, leaving no time for post-observation. The post-read now has
its own 160 ms budget, retaining exact runtime identity, two challenges, unique renderer work
and quiet cycle checks. No write is repeated. [Two independent guest trials](../test/speed-results/codex-turn7-draft-budget.json)
then pass 5/5 each, with draft wall p50/p95 3780/6754 and 3595/6386 ms. Warm p50/p95 is
3656/3784 and 3564/3748 ms, four warm samples per guest. Writes still take about 1 s.
These trials precede the final CI-payload matrix and do not overwrite the original failures.

## Primitive and safety evidence

The [local primitive evidence](../test/speed-results/codex-turn7-primitives-local.json)
records first and warm timings, independent counters, pixel comparisons and the native query
trace. The first complete passing run measures:

| Check | Result |
| :--- | :--- |
| Cold pointer | 735 ms, n=1 |
| 24-placement batches | 120/120 placements; call p50/p95 248/591 ms, n=5 |
| Batch throughput | median 96.7 actions/s, n=5; batch dispatch is not a verified AX action |
| Synthetic cancellation reply | p50/p95 5.8/6.2 ms, n=5 |
| Independently observed held cleanup | p50/p95 7.1/7.7 ms, n=5 |
| Enter native step | p50/p95 129.6/145.4 ms, n=5 |
| Typed seed plus Enter sequence | p50/p95 478/499 ms, n=5; no value-write retry |
| Input-driven digit | 5/5; decision-to-fresh samples 254, 283, 256, 256, 255 ms |
| Tiny digit pixel proof | 5/5 exact crop equality after fresh frame, causal input sequence and silence |
| Provider wedge | provider 15072 ms; native query 15076 ms; hand-back 9981 ms |

The digit update is sent immediately after a fresh frame. Confirmation requires matching
input sequence, a subsequent frame sequence, exact independent screenshot pixels and unchanged
sequence during silence. Age alone does not qualify. The wedge has a real injected initial
Shift receipt, a native query-enter/query-return interval, and a provider-side block marker
still present at return. Held samples before, at and after return are empty; the late `a` is
never delivered and independent global/fixture key counters stay unchanged afterwards.
The old caller-duration proxy was replaced by these direct blocked-worker checks: caller
cancellation can reply before the blocked provider returns. Both durations remain recorded.

A second independent guest repeats the complete primitive run successfully: 120/120 more
placements, five more Enter and digit checks, and three injected-stop cancellations. Its batch
call p50/p95 is 279/356 ms; cancellation reply 4.6/5.3 ms; native Enter 127.8/177.2 ms.
The second provider block lasts 15060 ms, with native query 15096 ms and hand-back 9945 ms.
Neither guest has held input at return or delivers the late action. These two passes quantify
reproducibility for this local build; they are not a universal focus reliability claim.

A [fresh trial of the preceding PR native](../test/speed-results/codex-turn7-primitives-prior-native.json)
also passes the same primitive harness with the candidate server and watcher repair. It measures
cold pointer 706 ms, batch p50/p95 247/594 ms, Enter 124.8/128 ms and hand-back 9973 ms during
a 15062 ms provider block. There is no measured additional batch speedup from the stricter
focus admission in this turn; its purpose is preventing keys when focus is unconfirmed. The
larger clock comparison also includes earlier native bulk-read work, not just this turn's edits.

Injected Escape is explicitly identified by the independent low-level hook. Its host cancel
rejects the active request and two queued requests, with no extra placement and no held input.
Deterministic native tests cover the hardware-stop decision logic; they do not prove a physical
keypress. Physical Escape is unperformed and its release gate remains open.

The first matrix primitive run fails because concurrent diagnostic rows interleave. The native
trace now formats one complete bounded JSON row before appending it in one write. Failed
trials remain in the evidence rather than being replaced by a later pass.

## Gates and release sequence

Local Node tests pass 538/538. Focused tests pass 41/41. The native addon and native test
executables compile. [Selected guest native tests](../test/speed-results/codex-turn7-native-tests.json)
pass 78 with one existing ignored test. The full native suite is not run on the host because
it creates windows and input. CI builds the native addon and runs Node/archive checks;
it does not run the entire native suite.

Full native clippy with `-D warnings` is not green: 35 diagnostics remain. Their primary
source spans match the original patched candidate exactly; three new diagnostic-helper safety
comments were repaired. The [comparison](../test/speed-results/codex-turn7-clippy.json) retains
the pre-existing findings; no lint was disabled.

Release readiness remains blocked by physical Escape evidence, incomplete genuine borrowing
acceptance under the guest policy, and intermittent renderer write confirmation. The safe
product resolution for callers that cannot accept borrowed-focus risk is current-only admission,
not automatic cooperation or a forced return. General borrowed-input success cannot be claimed.

After acceptance is resolved, the owner must approve merge, then dispatch the existing release
workflow on the approved default-branch SHA. Record source SHA, run and attempt, retained artifact
ID and digest; publish only those validated bytes through the existing publication guard.
Native 19.4.9-paotui.3 is a bundled unpublished candidate, not a new upstream publication.
Installed-host upgrade/rollback comes only after that gate and separate authorization.
