# Unattended Windows acceptance and release preparation

The owner authorises unattended owned fixtures on 16 December 2026. Merge, publication and installed-host changes remain gated.
This turn starts at `a69e482`; its first harness commit is `653022e`. Native source and the native patch remain unchanged.
The original [manual launcher](../test/run-owned-validation.cmd) stays available.

## Outcome

An unattended isolated path runs genuine Windows input without an operator. One complete primitive run passes, including independent hand-back while a provider blocks.
Repeated trials also expose startup refusal and intermittent native exact-foreground refusal. The guards stop those trials without replay or permissive fallback.
The complete seven-family matrix and the stronger final pixel proof remain incomplete, so this is not release-ready.

## Supported path

Run `node test/run-unattended-suite.mjs <new-results.json>` from the checkout.
Each baseline/candidate family gets a fresh Windows Sandbox environment; a final candidate environment covers primitives.
The suite stops on activity, foreground loss, refusal or cancellation. An ordinary effect failure stays a failure; its fixture closes before another independent case.

Prerequisites are Windows 11 x64 with working Sandbox/`wsb`, .NET Framework C#, the cached WebView2 SDK/runtime, and reviewed native files.
`PAOTUI_ACCEPTANCE_NATIVE` selects the exact candidate binary; otherwise staging uses `.native-build/turn4-final.node`.
The historical native baseline is `.native-build/claude-turn3-stamped.node`, SHA256 `c08a0b127cb486efc9bde550a9ce45ce8a89f4bf36a64900983290d9b21db6f5`.
The controller and server source are the candidate for both profiles: this isolates native changes, not whole historical-server performance.

The internal runner is `test/run-unattended-validation.mjs`; `PAOTUI_ACCEPTANCE_PROFILE` and `PAOTUI_ACCEPTANCE_FAMILY` select one case.
Staging records source/native hashes, fixture source/executable hashes and SDK version. It maps no home directory, personal app or browser profile.
The configuration disables networking, clipboard redirection and virtual GPU, with read-only input/runtime mappings and one writable results directory.
These are configuration records, not independent attestation of every guest policy.

The owned GUI launcher waits 45 seconds, then requires its exact foreground window, no held input and five seconds idle.
It starts its controller normally while foreground; it calls no activation, foreground-delegation or input-attachment API.
Before input the controller verifies HWND/PID and idle/held state, then observes non-injected activity and focus throughout every call.
Browser child association requires the exact owner HWND/PID, WebView2 process inventory and matching process start time; a name alone never grants ownership.
Native packet checks still require the exact target. Test-side owner association does not grant an owned popup permission to receive native input.

An initial guest lacks a login (`0x80070520`); another refuses PowerShell scripts. Both failures and cleanup remain recorded.
The final path uses purpose-built x64 fixture executables under unchanged policy, compiling the reviewed observer implementation into the executable.
Browser runtime files copy to guest-local storage before use. No policy, safeguard or system task is disabled, and no focus refusal is bypassed.
See Microsoft's [Sandbox CLI](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-cli) and [configuration documentation](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-configure-using-wsb-file).

## Seven-family evidence

Windows 11 x64; host i5-13600KF, 20 logical CPUs, 32 GiB RAM; guests expose 20 CPUs, 4 GiB RAM and software graphics, with Node 24.16.0.
No model runs occur. Planner-turn estimates remain separate from actual MCP calls. Guest timings do not replace earlier physical-host or v0.15.0 full-server results.

The [settled suite](../test/speed-results/codex-turn5-suite-settled.json) retains first/warm samples, p50/p95, attempts and errors.
The [earlier suite](../test/speed-results/codex-turn5-suite.json) records a correct stop when `rgnupdt` takes foreground.
Inactive fixture windows now stay behind the active fixture during setup rather than obscuring its hit-test surface.

| Family | Baseline evidence | Candidate evidence | Gate |
| :--- | :--- | :--- | :--- |
| Clock | 5/5, p50/p95 1633/2131 ms | 5/5, p50/p95 654/1878 ms | Isolated guest pass |
| Drawing/outline | 5/5, p50/p95 1593/2390 ms | 5/5, p50/p95 1500/2318 ms | Isolated guest pass |
| URL queue | One `ValueUnconfirmed`; independent field read matches requested URL | Not completed | No write replay; pending |
| Unsent draft | Startup foreground refusal, no input | Not completed | Pending |
| Diagram | Startup foreground refusal, no input | Not completed | Pending |
| Slow rendering | Not reached after safety stop | Not reached | Pending |
| Simultaneous windows | Not reached after safety stop | Not reached | Pending |

Clock gesture MCP p50 is 568 ms baseline and 559 ms candidate: the larger wall-time improvement comes from fresh AX reads.
Warm clock wall p50/p95 is 1380/1781 ms baseline and 642/657 ms candidate, four warm samples each.
Each trial independently verifies twelve added labels. The earlier 3644-to-4270 ms host regression is not a direct comparator.

## Primitive evidence

One [complete run](../test/speed-results/codex-turn5-primitives-passed.json) passes the checks below.
These are synthetic Windows inputs with independently observed application effects, not physical keyboard/mouse evidence.

| Check | Observed result | Scope |
| :--- | :--- | :--- |
| First pointer input | 670 ms; one stroke verified | First input after read-only admission |
| Throughput | 120 placements; 24 per gesture; call p50/p95 218/436 ms, n=5 | About 110 placements/s inside a guarded batch, not 110 independent MCP calls/s |
| Held-drag cancellation | Reply p50/p95 4.5/11.2 ms, n=5; five pointer-up effects and empty held state | Final harness adds separate cleanup timing |
| Enter | Step p50/p95 105/152 ms; full sequence 402/460 ms, n=5 | Initially empty fields typed; no retry after an uncertain value write |
| Digit after fresh frame | Five updates reach pipe and survive silence; confirmed input sequence advances | Scripted call start to fresh reply 219-238 ms, no model timing |
| Mid-lease wedge | Provider blocks 15.16 s; foreground returns independently after 9.98 s | Original document key count stays 180; wedge receives only initial Shift; no held input |
| Injected Escape and queued host cancel | Active plus two queued calls cancelled; zero queued placements; held state empty | Native hook rejects injected Escape as physical stop; no `UserStopped` provenance claimed |

A later [trial](../test/speed-results/codex-turn5-primitives-refusal.json) stops during Enter preparation with exact-target foreground loss.
Its post-cleanup snapshot again shows the intended fixture; it cannot identify the transient window at the failing native packet check.
The exact native guard remains unchanged. Capture native at-failure HWND/PID evidence before considering a repair; accepting all owned popups is unsafe.

The final harness strengthens digit verification with independent screenshot pixels of the count region, causal input counters and silence checks.
It also counts injected keydowns to detect late wedge delivery and witness synthetic Escape without pretending it is hardware.
Those stronger assertions are present and fail closed, but have not completed after later foreground refusal. No final pixel-proof or new counter result is claimed.
Per-process memory and physical-host WGC-versus-poll performance remain unmeasured here.

Physical Escape remains a separate required release observation under [iteration two](speed-turn2.md) and [iteration three](speed-turn3.md); unattended or injected tests do not satisfy it.
Twenty native control tests pass deterministically, including physical-stop accounting, queued generations, held-button release and cancellation.
They manufacture no hardware event and are not the full 713-test native suite.

## Exact native bytes and checks

The binary reports `19.4.9-paotui.3`, SHA256 `d657ff819c39b0c9256abbd325e1c2a43107236e3aa84a02f5beb6f9ab748ca9`.
It comes from Release validation runs `49556871472` and `49588944442`: every extracted native package file matches, though tarball packaging hashes differ.
One hundred paired query comparisons reproduce full response parity, accessibility-only duplicate invalidation, live refs and unchanged foreground.
The [query receipt](../test/speed-results/codex-turn5-ci-native-bulk.json) retains all first/warm samples and ten trials per query.

| Query | Walk p50/p95 ms | Fresh bulk p50/p95 ms |
| :--- | ---: | ---: |
| WinForms all, 215 nodes | 826/853 | 591/605 |
| WinForms buttons | 793/836 | 545/574 |
| WebView2 all | 122/182 | 46/69 |
| WebView2 buttons | 69/81 | 25/26 |
| WebView2 text fields | 59/69 | 24/25 |

Local repository checks pass 534 tests. New tests protect owner/process identity, safety-stop classification, startup bounds and observer cleanup.
PowerShell and compiled observer modes reject mismatched identity before `SendInput`.
CI exposes an observer ready-timeout leak: the unready helper remains alive after rejection. Cleanup now kills that helper before returning.
The parallel suite loads a freshly compiled copy of the same observer core, avoiding competing runtime compilation without increasing the five-second readiness bound.
CI also runs the original uncached PowerShell path separately. A one-millisecond forced-startup-timeout test verifies actual helper termination.
Exact-head CI results appear in PR 99 and the handoff; green source/archive checks do not turn incomplete live acceptance into a pass.

## Release gate

`node scripts/prepare-release.mjs <validated-native.tgz> <new-output-directory>` builds from committed HEAD without lifecycle scripts or installed-host changes.
It checks versions, checksums and identical ZIP/tar contents, then runs all 109 installer tests against each extracted archive.
These cover six hosts, upgrades, managed rollback, preferences and unrelated configuration. Final-head archives and hashes are identified in the handoff.
No merge, publication, installed-host change or upstream release occurs.

Resolve reproducible foreground admission/packet checks without weakening them; complete all seven families and final pixel/counter assertions before the coordinator's merge decision.
After merging, run Release on that exact default-branch SHA and obtain publication approval for its retained run, attempt, artefact ID and digest.
The promotion guard rejects PR artefacts. Installed-host rollout remains a separate approved action.
