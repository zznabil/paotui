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
The allowed activation does not establish a durable right to return. This policy was only read.
SetForegroundWindow does not disclose which eligibility condition failed; the trace cannot
establish an exact grant expiry time or attribute the refusal solely to the timeout setting.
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

### Final paired matrix with CI native bytes

The [final matrix](../test/speed-results/codex-turn7-ci-matrix.json) runs all seven families
for both profiles and candidate primitives in separate guests. Every guest closes. Both profiles
use the same repaired server; baseline native stays at the historical stamped build. Candidate
native is the CI-built payload, SHA256 `eef0ec7b4b73203eaf75a7248a3f2d0567e30b19cf55ef361405e08badc4479c`.
The archive from run `49656675587`, artifact `16934518112`, has SHA256
`346def789bd043b738f20961cf88a797af154c656bf0002f41ed6403f9be9c63`.
The native patch is unchanged from its build at `ada7e6c`, independently verified at `d8b6f17`.

| Family | Baseline success, p50/p95 ms | Candidate success, p50/p95 ms |
| :--- | :--- | :--- |
| Clock | 5/5, 1629/2463 | 5/5, 659/1826 |
| Drawing/outline | 5/5, 1598/3665 | 5/5, 1517/2647 |
| Diagram | 5/5, 926/2980 | 5/5, 785/2351 |
| URL queue | 5/5, 1656/2839 | 5/5, 1531/3053 |
| Unsent draft | 5/5, 4115/6230 | 5/5, 3594/6351 |
| Slow rendering | 0/1 attempted; hand-back refused | 0/1 attempted; hand-back refused |
| Simultaneous windows | 0/1 attempted; hand-back refused | 0/1 attempted; hand-back refused |

Each profile completes 25 of 27 attempted family repetitions. Eight planned repetitions per
profile remain unattempted after the two refusals; this is an incomplete acceptance result,
not 35/35. Across the local and CI matrices, all four slow attempts and all four parallel
attempts refuse hand-back (two per profile, with different candidate build profiles).
Those are independent guest trials rather than four homogeneous final-payload samples.
No action is replayed. Foreground remains on the borrowed window at the refusal, until fixture
teardown; this is not a successful restoration or a zero-foreground-change result.

The watcher repair now has 20/20 passing draft sequences in four independent guests: two
candidate trials, then one final baseline and one final candidate. Earlier failures remain
retained. Longer-run confirmation reliability and the roughly 1 s write cost remain limitations.
Final candidate clock warm p50/p95 is 658/1148 ms (n=4); cold first is 1826 ms.

Final CI-native primitives pass with cold pointer 754 ms; 120/120 placements; batch call
p50/p95 248/387 ms and median 96.6 actions/s (n=5). The independent observer sees VK_LBUTTON
held before each of five cancellations, and no held input afterwards; reply p50/p95 is
3.9/4.8 ms and observed cleanup 5.1/6.0 ms. Enter is 126/175 ms; typed-seed plus Enter
426/497 ms (n=5). Five immediately post-frame digit changes have decision-to-fresh samples
215, 252, 253, 230 and 224 ms, matching causal sequence, counter and independent pixels,
with no lost update followed by silence. Fresh-read samples span 33–65 ms, missing the 33 ms
goal at the tail. These local UI timings do not measure inference latency.

The provider blocks for 15059 ms, with a native query lasting 15078 ms. Hand-back is observed
at 9954 ms while that provider is still blocked; 890 held-input samples are empty and counters
prove no late action. The initial Shift is a tap, not a held-key cleanup test; held mouse cleanup
is independently established by the cancellation cases. Injected Escape, paired with host
cancellation, stops one active and two queued calls, with no queued placements and no held input.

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

Release readiness remains blocked by physical Escape evidence and incomplete genuine borrowing
acceptance under the guest policy. Renderer confirmation now passes the repaired trials above;
the earlier failures and remaining speed limitations are retained. The safe
product resolution for callers that cannot accept borrowed-focus risk is current-only admission,
not automatic cooperation or a forced return. General borrowed-input success cannot be claimed.

After acceptance is resolved, the owner must approve merge, then dispatch the existing release
workflow on the approved default-branch SHA. Record source SHA, run and attempt, retained artifact
ID and digest; publish only those validated bytes through the existing publication guard.
Native 19.4.9-paotui.3 is a bundled unpublished candidate, not a new upstream publication.
Installed-host upgrade/rollback comes only after that gate and separate authorization.

The manual option remains `test/run-owned-validation.cmd primitives`, now accepting
`PAOTUI_ACCEPTANCE_NATIVE` to select the reviewed CI payload instead of an old local default.
Its [missing-payload check](../test/speed-results/codex-turn7-manual-missing.json) exits before
launching a fixture. A future operator must use an isolated interactive Windows test environment,
verify the uniquely named HWND/PID, click Begin themselves, release all held input and allow
the five-second quiet admission. Press a physical Escape only at `PRESS ESCAPE NOW`, then retain
the independent hook classification and queued-call results. Record whether input came through
a VM console; do not call transport-injected input physical. If the environment cannot supply
the required evidence, that gate stays open. No manual input is performed in this turn.

The final-head background-target rerun also exposes a caller classification gap: the new
`ForegroundRequired` refusal stops the sequence but was not named by the unattended whole-guest
stop classifier. The classifier now stops on it, native `InputFailed` and `UserIntervened`,
including unconfirmed keyboard focus. The regression checks keep ordinary `ValueUnconfirmed`
as a failed case rather than a physical-activity claim. This strengthens stop propagation;
it does not turn any failed effect into a pass or permit replay.
