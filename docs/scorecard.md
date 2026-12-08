# MCP scorecard

| Measurement | Calculation | Compare only |
| :--- | :--- | :--- |
| Portable score (0–100) | `100 × (60 × mean correctness + 25 × mean reliability) / 85` | Same action set, repeats and scored coverage |
| Local speed (0–100) | `100 × mean(min(1, budget / success p95))` | Same machine and successful latency coverage |
| Legacy composite (0–100) | `60 × mean correctness + 25 × mean reliability + 15 × mean legacy speed` | Historical runs on the same harness |

**TL;DR:** The portable score measures verified effects and safe refusals, with a separate local speed score.  
Each valid action has equal weight. Reliability penalises timeouts. Legacy speed uses non-timeout replies, including errors; local speed counts successful samples only.

## Calibration

![Legacy scorecard composite with script 4ea9836: 55.4 for v0.3.2, 95.8 and 96.5 for unchanged HEAD, and 91.8 with the Tab fix removed.](../assets/scorecard-legacy.svg)

| Portable round 3, 2 December 2026 | Portable score | Scored attempts | Local speed | Latency coverage |
| :--- | ---: | ---: | ---: | ---: |
| Unchanged A | 100 | 43/44 | 99.44839857651246 | 20/21 |
| Unchanged B | 100 | 43/44 | 99.99001996007983 | 20/21 |
| Deliberately broken delta (full frame instead of crop) | 96.79144385026738 | 43/44 | 99.70489750901702 | 19/21 |

Neither cohort rates the current release or compares agent hosts. Portable runs use addon `19.3.0` and the same benchmark: `7ed59b728255b590c33a3436c7ac7c233a7a68bb5df03545dde224fe397db595`.  
The broken build fails both delta attempts; its speed has different coverage. Noise bands of ±0.5 portable and ±0.75 local points remain provisional.

## Scored actions and budgets

| Action | Independent check | Success p95 budget (ms) |
| :--- | :--- | ---: |
| `list_windows` / `capabilities` | Workbook is listed / returned object names a backend | 200 / 300 |
| `ax_find_substring`, `ax_find_exact`, `ax_find_empty`, `ax_find_value_hit` | Exact “Bold” ranks first or only; empty result is `[]`; observer’s cell value is found | 5000 |
| `ax_find_within` | Find “Pick i” in the specified group at the observer’s bounds | 500 |
| `type_text_tab` / `press_keys_dialog` | Adjacent Excel cells match / Ctrl+H opens exactly one Find and Replace | 1000 |
| `element_press_modal` | Replace All opens a message box and the call returns without error | 3000 |
| `set_value_format_type` / `set_value_dv_source` | Verify the new Format Cells Type / Data Validation Source text | 2000 |
| `click_window_frame` | Select the cell using `frame: "window"` after reset | 1000 |
| `drag_background` / `drag_takeover` | Verify the fill through “Apr”; the background case also accepts a correct takeover hint | 2000 |
| `aliases` | `raise_window({target})` and `window:<id>` work | 5000 |
| `uia_stall` | Window list answers in ≤1 s during a stalled tree read; after dismissing the owned dialog, find the seeded cell | 40000 |
| `delta` | Unchanged returns no image; changed crop matches the observer, is <10% of full frame and preserves input coordinates | 3500 |
| `save_as` | Reopen the unique scratch file and verify its contents | 4000 |
| `browser_chrome` / `browser_crowded_close` | Ctrl+W leaves the other tab; hidden Close affects only the intended tab or refuses safely before the visible Close path | 5000 / 6000 |
| `chromium_background_press` | Verify owned foreground and one press, or zero with a refusal that names the holder and gives a recovery step | 2500 |
| `webview2_element_click`, `webview2_overlap_click`, `webview2_descendant_click` | Confirm the intended counter, no overlapping or child clicks, and valid foreground refusal where allowed | 2500 |
| `menustrip` / `stale_refs` | Menu action changes the fixture label / stale ref refuses and leaves the sibling unchanged | 2500 / 2000 |
| `clipboard` | Verify text round-trip and restore an initially empty clipboard only if the sequence and marker still match | 1500 |

A separate server verifies effects through AX, pixels, scratch browser targets or reopened files. No images go to a model.  
Most actions run five times; the stall check runs twice. A refusal counts only if it is expected and the observer verifies safe state.

## Diagnostics and limits

| Case | What the report means |
| :--- | :--- |
| False success / false failure | Success without the effect / error despite the effect |
| Invalid setup | No action request reached the server. Failure after the first request counts against the score. |
| Coverage and cost | Keep planned/scored attempts, setup skips and post-action failures. Count retries, calls, images, pixels and token estimates per verified completion, including failed-attempt costs. |
| Report only | Covered click did not discriminate; the GPU fixture does not prove Electron recovery; shared-desktop Calculator is skipped when ownership cannot be proved. |
| AX and display | Text and frame results are compared with full seeded labels and sampled refs. Display coverage needs separate markers on multiple displays. |
| Foreground samples | Start/end identities can miss intermediate changes. The report separates explicit takeover requests from confirmed fallbacks. |

Total server-internal retries and restarts are unavailable. Per-completion cost is `null` when no completion verifies. Stale-ref refusal has no speed eligibility.

## Run the scorecard

| Mode | Run or enable | Condition |
| :--- | :--- | :--- |
| Diagnostic (default) | `node test/scorecard.mjs` | Unlock Windows; leave an existing foreground window for takeover to restore. |
| Quiet gate | `node test/scorecard.mjs --desktop quiet --runs 2` | Leave input to the harness; it checks desktop identity, foreground samples and child-process exits. |
| Contention | `node test/scorecard.mjs --desktop contention --runs 1` | Run separately. An owned window competes for foreground during Ctrl+H. |
| Focused / alternate build | `--only a,b` / `--server <root> --label <name>` | Do not compare a subset with a full run. Use a released or extracted server tree. |
| Legacy rescore | `node test/scorecard.mjs --rescore <result.json>` | Rescores historical files; older files can lack planned counts. |
| Stress and Escape | `--stress-tab N` / `--escape-gate` | Unscored. The Escape probe requires a human physical key press and early release of the held Shift. |
| Isolated clipboard | `--isolated-clipboard` | Only on a dedicated, unshared desktop. A nonempty clipboard is skipped. |

Requires Windows build 22000 or later. WebView2 checks need the runtime and a cached WinForms SDK in `NUGET_PACKAGES` or the default NuGet cache.

In an approved exclusive slot, diagnostic runs MAY use `--foreground-handoff` with `--owned-window-capture`. If prompted, select the named fixture from the Windows taskbar. Leave its controls untouched.

The runner checks the exact window, process and title before continuing. If the window changes or does not reach the foreground, the run stops.

## Run the owned hold check

Use an approved exclusive desktop slot on unlocked Windows. Set `PAOTUI_NATIVE_FILE` to the absolute path of the candidate addon, then run `node test/live-hold.mjs`.

To verify startup without capturing pixels or sending input, run `node test/live-hold.mjs --startup-only`.

The scratch window MUST gain foreground through normal startup. Leave it untouched. The runner stops if the exact window loses foreground or its process identity changes.

The check keeps `prefer` takeover, requires native foreground and pointer checks, and captures only the owned window. It does not retry a refused hold in the background.

## Ownership and cleanup

| Target | What the harness verifies |
| :--- | :--- |
| Excel `/x` | Own PID, start time, workbook path and tracked dialog HWNDs. Close only the verified scratch workbook. Unknown state leaves Excel and its files in place. |
| Save As / browser | Owned dialog PID and owner HWND; unique file path. Disposable WinForms and Chromium fixtures only. |
| Calculator / Notepad | Skip Calculator when ownership is unprovable. The current harness does not launch Notepad. |
| Excel termination | Terminate the pinned process only after zero Protected View windows and zero workbooks. Those counts are separate and cannot be atomic with termination. |
| Process inventory | Check admitted processes and the job’s active count. A quiet run with a child alive at the deadline does not qualify. |

The user accepted the late Excel arrival race on 2 December 2026. An Excel client targeting that instance can open a workbook after the zero-count checks.  
[Full run history, exclusions and raw evidence](https://github.com/zznabil/paotui/blob/v0.12.0/docs/scorecard.md) · Next: [Choose a run mode](#run-the-scorecard).
