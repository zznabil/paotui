# Unattended acceptance and release preparation

The owner authorises unattended owned fixtures on 16 December 2026; merge, publication and installed-host changes remain gated.
The existing [manual launcher](../test/run-owned-validation.cmd) stays available.

## Supported unattended path

Run `node test/run-unattended-validation.mjs` from this checkout.
The runner stages tracked source, explicit native binaries, production dependencies and a WebView2 SDK in a fresh scratch directory.
It maps no home directory or browser profile.

Windows Sandbox receives read-only inputs and runtime binaries, one writable results directory, disabled networking and disabled clipboard redirection.
The supported `wsb start`, `connect`, `exec --run-as ExistingLogin` and `stop` commands manage only the newly generated environment ID.
Command waits, startup admission and the complete session have bounds; cleanup retains receipts and results.
See Microsoft's [Sandbox CLI](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-cli) and [configuration documentation](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-configure-using-wsb-file).

`PAOTUI_ACCEPTANCE_NATIVE` selects an exact candidate `.node` file; otherwise staging uses `.native-build/turn4-final.node`.
Staging records its SHA256 and source head.
The historical baseline remains `.native-build/claude-turn3-stamped.node`.
Guest timings compare the same isolated environment; they cannot stand in for host-machine timings.

The family harness adds `--unattended true`; the primitive harness adds `--unattended`.
Both require five seconds idle, no held input, independently matched child PID/HWND and normal startup foreground before input.
Neither retries activation or bypasses Windows refusal.
Real activity, unexpected focus, failed effects and refusal stop the run.

## Observed constraints

On this machine, normal host fixture startup does not gain foreground.
The recorded [trial](../test/speed-results/codex-turn5-unattended-families.json) stops before input; no family completes.
Hidden PowerShell startup can also leave a normal form unshown, so unattended fixture startup explicitly requests a visible owned process.
Background companion forms retain `NoActivate`.

Sandbox starts, but its supported interactive probe returns `0x80070520`: no logon session exists.
A guest session query shows only services, a connected session without a user and a listening session.
No guest logon command or acceptance fixture starts.
The [bounded-run receipt](../test/speed-results/codex-turn5-sandbox.json) records refusal and successful environment cleanup.
No credentials, policy changes, synthetic focus trick or alternate privileged input session replaces that missing interactive login.

## Acceptance matrix

| Surface | Current evidence | Conclusion |
| :--- | :--- | :--- |
| URL queue and unsent draft | Host startup refused before input; guest lacks login | Pending |
| Clock, drawing and diagram | Same admission failure | Pending; clock regression remains unmeasured |
| Simultaneous windows and slow rendering | Same admission failure | Pending |
| Cold input, throughput and Enter | Checks retained in both paths | Pending |
| Fresh-frame digit followed by silence | Check retained in primitive path | Pending |
| Mid-lease provider wedge and held-input cleanup | Actual foreground check retained | Mandatory acceptance gate remains pending |
| Native physical-stop, queued generations and holds | 20 local native control tests pass | Deterministic logic only; no hardware event claimed |
| Injected Escape | Identity refusal tested without input; guest delivery unavailable | No end-to-end injection claim |
| Repository tests | All 529 tests pass, including the new observer regression | Final-head CI still required |

Windows' native Escape hook intentionally rejects `LLKHF_INJECTED`.
The unattended primitive check labels injection explicitly and requires that replies never acquire `UserStopped` hardware provenance.
It then cancels the active and queued requests through the host and independently checks held state and placements.
Physical Escape remains a separate optional operator observation; deterministic tests do not become hardware evidence.
The manual path still tests the real key end to end.

The observer regression exposes and fixes cleanup after its helper already exited on a guard refusal.
No input is sent: HWND zero cannot match the claimed process's foreground window.

## Exact CI native bytes

The native archive comes from successful Release validation run `49556871472`, source `a69e4829b563b0e61322bb06d3b1c551f70a6058`.
Its extracted binary reports `19.4.9-paotui.3`, SHA256 `d657ff819c39b0c9256abbd325e1c2a43107236e3aa84a02f5beb6f9ab748ca9`.
This turn changes no native source or patch.

Ten paired trials per query reproduce complete response parity, accessibility-only duplicate invalidation, live references and unchanged foreground.
The comparison toggles bulk reading inside that exact binary; it does not compare model calls or simulate inference.
Sandbox startup overlaps this background experiment, so these are paired local measurements under that load.
Full first/warm distributions appear in the [raw receipt](../test/speed-results/codex-turn5-ci-native-bulk.json).

| Fixture/query | Original walk p50 / p95 ms | Fresh bulk p50 / p95 ms |
| :--- | ---: | ---: |
| WinForms all, 215 nodes | 826 / 853 | 591 / 605 |
| WinForms buttons | 793 / 836 | 545 / 574 |
| WebView2 all | 122 / 182 | 46 / 69 |
| WebView2 buttons | 69 / 81 | 25 / 26 |
| WebView2 text fields | 59 / 69 | 24 / 25 |

## Release sequence

`node scripts/prepare-release.mjs <validated-native.tgz> <new-output-directory>` builds from the exact committed HEAD.
It bundles production dependencies and the supplied native tarball without scripts or installed-host changes.
It checks versions, checksums, identical ZIP/tar contents and every installer test against each extracted bundle.
Installer fixtures cover six hosts, upgrade, managed rollback, existing preferences and unrelated configuration.
Local output is preparation evidence; it is not the default-branch promotion artefact.

The remaining sequence is: complete foreground acceptance, obtain the coordinator's merge decision, validate Release on the resulting default-branch SHA, then obtain publication approval for its retained artefact and digest.
The publication guard requires that exact successful default-branch dispatch and does not accept a PR artefact.
Installed-host rollout remains a separate approved action.
This candidate is not release-ready while actual foreground safety acceptance lacks evidence.
