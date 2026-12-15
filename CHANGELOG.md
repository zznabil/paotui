# Changelog

All notable changes to this plugin. Versions follow [Semantic Versioning](https://semver.org/). The release workflow publishes the section of the tagged version as the GitHub release notes.

## [Unreleased]

## [0.16.0]

### Added

- `run_sequence` accepts `requireForeground: true` for an atomic native admission that requires the target already be foreground and issues no activation request. Unsupported addons refuse this mode rather than borrowing foreground.
- Opt-in live perception: `live_start`, `live_frame` and `live_stop` watch up to four windows with adaptive capture, changed regions and fresh-frame checks. `live_frame` returns only pixels confirmed after the last input to that window and at most `maxAgeMs` (default 100) before the call, or `StaleFrame`, so a small change an idle app makes by itself is not hidden by an older confirmation. Moves, resizes, scale and title changes, process reuse and closed windows start a new epoch and drop cached refs. A separate read-only worker prepares focus, dialogue, loading and control observations.
- Optional private live stream: a token-protected local named pipe, never a network listener. Each client holds at most one unsent frame; nothing is saved. [Client](scripts/live-client.mjs)
- `run_sequence` runs up to 50 local steps on one window in one call with a receipt per step. It checks Escape, cancellation, window identity, foreground and new dialogues before each step, waits on real UI changes, checks postconditions and stops at the first divergence without repeating completed steps. Controls named like Send, Submit, Delete or Pay stop with `ApprovalRequired` unless the user authorised that exact action.
- `gesture` sends paths (lines, Bézier curves, arcs), several strokes, repeated placements (points, rings, grids) and timed key sequences in one call. Each step goes out once; Escape or cancellation stops it between steps and the native layer releases held input.
- `ax_find` `cache: true` reuses a validated ref of an earlier unique match, then hit-tests the old position, then searches the window. Input to a window drops its cached refs.
- Event-driven window capture through Windows.Graphics.Capture where the addon supports it, with PrintWindow as the fallback. Covered windows keep their own pixels.
- Guarded foreground input uses one bounded native takeover lease per sequence or gesture: one activation and hand-back, identity, geometry and user-activity checks before each step, and a failure fence after expiry or interruption. Older addons are refused for guarded foreground steps instead of falling back to unguarded input.

### Changed

- Chromium value confirmation gives its post-hit-test renderer observation a separate bounded window, so a slow provider read cannot consume that observation budget; identity and renderer-response checks remain required.
- **Native addon:** `@oh-my-pi/pi-natives-win32-x64@19.4.9-paotui.3` replaces `19.4.9-paotui.2`.
- `run_sequence` searches the whole window (or a `within` container) for every `find`, so a duplicate target that appeared since an earlier lookup stops the step as `Ambiguous` instead of acting on a cached ref.
- After physical Escape, every input call already queued behind the stopped call is refused with `UserStopped`; nothing of theirs is sent.
- A window whose UI thread does not answer within 500 ms is refused with `WindowUnavailable` before an accessibility read or action, so nothing waits for the app to recover and no posted click runs late.
- A client cancel during an input call's audit capture replies at once and discards the capture worker.
- Chromium value verification reuses one warm watcher process instead of starting and compiling PowerShell for every write. Standalone `element_set_value` keeps its 1.5 s revert observation.
- Live capture of a window pauses while input to that window is in flight.
- Measured baseline and results for this iteration: [docs/speed.md](docs/speed.md).

### Fixed

- Ref-based keyboard input confirms the exact focused element before sending keys and avoids redundant UIA focus changes on an already focused field. Unconfirmed focus refuses input even in advisory mode.
- Cleanup leaves a new foreground window untouched when no window was borrowed, rather than reactivating the original target.

- Guarded foreground input no longer stops when Windows briefly reports an embedded child window, such as a WebView2 renderer, as the foreground window. The child resolves to its exact top-level window; owned popups stay separate targets and are still refused.
- Chromium value writes are confirmed when UI Automation reports the web element's process as 0: the renderer check finds the browser process from the element's host window.
- A value watch cancelled by its startup bound no longer arms the write when the watcher becomes ready late. `ValueUnconfirmed` replies name the failed watcher check and its timings.

## [0.15.0]

### Changed

- **BREAKING:** paotui supports Windows x64 only. The installer and server refuse Windows on Arm before downloading dependencies or changing host configuration. Both release archives bundle the x64 addon, and releases publish one x64 native tarball.
- Source setup checks the physical Windows architecture before starting npm.
- Update the Windows x64 desktop addon to upstream 19.4.9 while retaining Paotui’s fixes. [Issue #88](https://github.com/zznabil/paotui/issues/88)

### Fixed

- Confirm Chromium click targets through passive WebView content. Keep warnings when another control is in the way or the pointer hit cannot be confirmed.
- Use the visible WebView host for accessibility actions without treating its modal dialogues as the same window. Queue native button actions so Save As can complete outside the input callback.
- Return confirmed focus or `null` without activation. Skip duplicate accessibility refs and match whole roles in window and scoped queries.
- Report checkbox and radio state when the provider exposes it. Leave unsupported state absent.

## [0.14.0] - 2026-12-08

### Changed

- Input verification is advisory across hosts. No inspection receipt is required. Before/after window captures fall back to the display; failed captures, uncertain pointer placement and unconfirmed focus report warnings without vetoing input. Physical Escape, takeover refusal and consequential-action approvals remain in force. Uncertain delivery is never replayed automatically.
- Windows x64 and Arm64 native addons are built with paotui's patch and shipped in paotui's own release. Repository installs fetch the matching paotui build; no upstream package release is required.

## [0.13.0] - 2026-12-08

### Fixed

- OMP checks actual Paotui tool execution rather than matching input-tool names inside help requests or inert examples.
- Managed OMP input requires a server-owned observation of the exact target, checked again before native delivery. Changed or unavailable evidence refuses input.
- The upgrade replaces an unchanged managed takeover reminder with blocking verification. Edited or user-owned rules stop migration before host changes.
- Required approvals, physical Escape, takeover preferences, Windows permissions and locked-screen protections remain in force. This is a verification correction, not YOLO mode.


## [0.12.3] - 2026-12-07

### Changed

- Decode screenshot pixels in place instead of copying every PNG row. Keep pixel output and blank-frame behaviour unchanged.

## [0.12.2] - 2026-12-07

### Changed

- Share full-frame processing between screenshot and observe. Keep frame IDs, screenshot deltas and accessibility output compatible.


## [0.12.1] - 2026-12-07

### Changed

- Reuse already decoded window pixels for screenshot changes instead of decoding the comparison image twice. Keep the existing window identity, fallback and crop behaviour.


## [0.12.0] - 2026-12-05

### Changed

- **BREAKING:** paotui now requires Windows 11 (build 22000 or later). It no longer starts on macOS, Linux or earlier Windows versions. Both release archive formats bundle the Windows x64 and Arm64 addons. [Issue #68](https://github.com/zznabil/paotui/issues/68), [PR #71](https://github.com/zznabil/paotui/pull/71)
  - `element_select_text` is no longer available.
  - `click`, `element_click` and `element_press` reject the `menu` option with `InvalidArguments`.
  - `open_application` rejects the `app` and `reveal` options with `InvalidArguments`.
- The bundled Windows desktop addon is now 19.4.4. [Issue #16](https://github.com/zznabil/paotui/issues/16), [PR #75](https://github.com/zznabil/paotui/pull/75)

### Added

- `paotui install [--all | <host>...] [--exclusive]` and `paotui uninstall <host>` wire paotui into Claude Code, Antigravity, Codex, oh-my-pi, OpenCode and Hermes from one shared install folder. Every edit is idempotent and backed up. Uninstall removes only paotui's own entries. `--exclusive` turns off each host's built-in computer use and reports what it changed. The installer refuses, before writing anything, to take over a Claude Code paotui registration it did not create, and names one step that fixes it. [Issue #21](https://github.com/zznabil/paotui/issues/21), [PR #74](https://github.com/zznabil/paotui/pull/74), [Issue #77](https://github.com/zznabil/paotui/issues/77), [PR #78](https://github.com/zznabil/paotui/pull/78)

### Fixed

- `element_press` refuses a browser tab's hidden Close button (zero-size or offscreen in a crowded tab strip) before sending input. The refusal names the working route: select the tab, then press its visible Close button. Page buttons that share the class name are unaffected. [Issue #20](https://github.com/zznabil/paotui/issues/20), [PR #73](https://github.com/zznabil/paotui/pull/73)
- `element_press` accepts `AXInvoke`, `AXPress`, `invoke` and `press` in any case. An unknown action gets `InvalidArguments` that lists the valid actions, and no input is sent. [Issue #72](https://github.com/zznabil/paotui/issues/72), [PR #76](https://github.com/zznabil/paotui/pull/76)
- Readback and manual recovery guidance are kept when Windows cannot verify a target's integrity.
- The npm addon-install timeout no longer tells users to stop an install that has already exited. [Issue #79](https://github.com/zznabil/paotui/issues/79), [PR #80](https://github.com/zznabil/paotui/pull/80)

## [0.11.1] - 2026-12-04

### Fixed

- On Windows, Chromium `element_set_value` now verifies committed writes even with a busy renderer or a stale UI Automation (UIA) cache. [Issue #63](https://github.com/zznabil/paotui/issues/63), [PR #65](https://github.com/zznabil/paotui/pull/65)
- A bounded renderer responsiveness check runs before the final read of the field. When freshness cannot be shown, the tool returns `ValueUnconfirmed` (`isError: true`) and asks callers to re-read the field before retrying.
- WebView2 and Brave tests recorded 0 false successes across delayed reversions, rejections and renderer stalls.
- The rebase onto 0.11.0 preserves `takeover: prefer` as the default.

### Known issue

- A committed write can still intermittently return `ValueUnconfirmed`. This is safe: the tool reports an error rather than claiming success without fresh evidence.

## [0.11.0] - 2026-12-04

### Changed

- Real pointer and keyboard input is the default (`takeover: prefer`). Choose `fallback` to try background input first or `refuse` to disable takeover. [Issue #66](https://github.com/zznabil/paotui/issues/66), [PR #67](https://github.com/zznabil/paotui/pull/67)

### Fixed

- On Windows, foreground-only accessibility actions can take over under `prefer` and `fallback`. A coordinate click in Chromium no longer needs a separate takeover request under the default.
- If Windows refuses default takeover before sending input or has no foreground window to restore, paotui tries background input once. If the background route is unavailable after a refused activation, paotui retries takeover. Multi-step replies distinguish mixed delivery and report completed steps on errors. Guarded accessibility actions report when takeover was used and where focus ended.

## [0.10.4] - 2026-12-04

### Fixed

- On Windows, browser `element_set_value` checks the original field for an observable value change before reporting success. A confirmed write succeeds even if the provider reported a stale result. Rejected, reverted, or unverified writes return an MCP error and ask the caller to inspect the field before retrying. [Issue #60](https://github.com/zznabil/paotui/issues/60), [PR #62](https://github.com/zznabil/paotui/pull/62)
- A current UI Automation read confirms an empty value when the browser's accessibility node omits it. Protected fields return `ValueUnconfirmed` when their value cannot be verified.
- `UserStopped` and `Cancelled` take priority over write results. Escape is reported on the call it stopped, including when the native worker is recycled.

### Known issue

- A write can commit while a busy Chromium renderer still exposes stale accessibility data. If readback shows no value change, the call can return `ValueUnconfirmed` after the write landed. [Follow-up issue #63](https://github.com/zznabil/paotui/issues/63)

## [0.10.3] - 2026-12-04

### Fixed

- On Windows, `element_click` in Waterfox and other Gecko browsers checks for a pointer point on the requested element. It skips points that hit covering controls or independently actionable descendants. When no checked point reaches a group, a refused plain click suggests `element_press` on the same group in the foreground. [Issue #54](https://github.com/zznabil/paotui/issues/54), [PR #59](https://github.com/zznabil/paotui/pull/59)
- Disabled Gecko elements refuse both `element_click` and `element_press` before sending input. [Issue #55](https://github.com/zznabil/paotui/issues/55)
- In refuse mode, Gecko accessibility presses and writes require the ref's owning window to have the foreground. The refusal tells the caller how to bring that window forward. [Issue #56](https://github.com/zznabil/paotui/issues/56)
- Gecko `element_set_value` reads back a possible write after an uncertain provider error and asks the caller to inspect an unconfirmed value before retrying. It preserves user stops and cancellations, reports read-only or unsupported writes as errors, and skips a write when the value already matches. [Issue #57](https://github.com/zznabil/paotui/issues/57)
- Gecko `element_type` verifies that the requested field has keyboard focus before sending keystrokes in takeover mode. [Issue #58](https://github.com/zznabil/paotui/issues/58)

### Known issues

- Gecko can expose an associated HTML label with an explicit `role="group"` as an actionable group. Clicking or pressing that ref can trigger the associated control. [PR #59](https://github.com/zznabil/paotui/pull/59)
- WebView2 `element_set_value` can change the field and then report that no input was sent. [Issue #60 remains open](https://github.com/zznabil/paotui/issues/60)

## [0.10.2] - 2026-12-04

### Fixed

- On Windows, WPF refusals from `element_click` and coordinate `click` now explain why takeover is unavailable, including when the plugin's takeover setting is `refuse`. [Issue #50](https://github.com/zznabil/paotui/issues/50), [PR #52](https://github.com/zznabil/paotui/pull/52)
- A desktop hit-test names the covering window or popup when it can verify the hit. The reply gives one recovery instruction based on the target's focus. When a popup covers a target without confirmed focus, the reply asks the user to dismiss the popup and bring the target forward.
- Unsupported gestures such as right-clicks, double-clicks, and modified clicks ask for manual input. Disabled controls ask the user to wait until they are enabled. For a control without a UI Automation press action, the reply suggests a clickable ancestor, permitted takeover, or manual input.

## [0.10.1] - 2026-12-04

### Fixed

- On Windows, `element_click` uses system pointer input for WebView2 and other Chromium controls when takeover is allowed. If takeover is unavailable, it reports that no input was sent and gives a recovery step. [Issue #46](https://github.com/zznabil/paotui/issues/46), [PR #49](https://github.com/zznabil/paotui/pull/49)
- Chromium clicks confirm the requested element or its passive content before sending input. The check rejects points that hit an overlapping control or a child with its own action. Disabled controls and targets with no confirmed hit return a refusal. [PR #49](https://github.com/zznabil/paotui/pull/49)

### Changed

- The release workflow verifies checksums for the ZIP and tar.gz and validates both extracted packages with pinned Claude Code and Antigravity CLIs in strict mode. Pull requests now run these release checks. [Issue #44](https://github.com/zznabil/paotui/issues/44), [PR #48](https://github.com/zznabil/paotui/pull/48)

### Known issue

- A covered WPF control can return a background-only `element_click` refusal that omits the foreground window and recovery step. [Issue #50 remains open](https://github.com/zznabil/paotui/issues/50).

## [0.10.0] - 2026-12-03

### Fixed

- On Windows, a foreground-only accessibility action or a refused activation now names the foreground holder when available and gives one recovery step. Background-only Chromium input asks the user to act manually. Default coordinate clicks can still take over when a visible native control requires the foreground. [Issue #39](https://github.com/zznabil/paotui/issues/39), [PR #45](https://github.com/zznabil/paotui/pull/45)

### Added

- The Windows scorecard checks a button press in a scratch Chromium app behind an owned foreground window. It uses two accessibility reads to confirm the button count and checks the refusal for one recovery step.

### Known issue

- An open WebView2 issue can cause `element_click` to report `sent` while the HTML button remains unchanged. [Issue #46](https://github.com/zznabil/paotui/issues/46)

## [0.9.1] - 2026-12-03

### Fixed
- The Antigravity desktop app found no `plugin.json` at the plugin root and skipped paotui's manifest (#38). The Antigravity manifest now lives at the root; `.antigravity-plugin/plugin.json` is removed, because agy prefers a nested copy and strict validation fails when both exist.

### Fixed

- Antigravity desktop and the agy CLI now read the same root `plugin.json`. This fixes desktop manifest loading and passes agy strict validation (#38).

## [0.9.0] - 2026-12-02

### Changed
- Scorecard v2 (`test/scorecard.mjs`, `docs/scorecard.md`). It adds a portable score (correctness + reliability, comparable across machines), a same-machine local speed score measured on verified successes, and the legacy 60/25/15 composite for history. New owned-fixture actions (delta screenshots, Save As, browser chrome, stale refs, menus) and report-only checks. Per-completion counts and machine metadata are recorded. The harness only touches windows it can prove it owns and checks for leftover processes before and after each run. Developer tooling only: the MCP server's behaviour is unchanged.

## [0.8.0] - 2026-12-02

### Fixed
- A native refusal to send input to an AppContainer or other restricted window ("cannot read process … integrity token") now names the likely cause and a safe next step (#27). For a refused button: read the state through AX, then ask the user. For a refused window: read the state, then `element_focus` (which can bring the window to the front) and one `element_press`, verified through AX. Elevated targets are still refused.

## [0.7.0] - 2026-12-02

### Added
- Every image result carries a short caption a host can keep after dropping the image: target, title, size, view (full, zoom, changes or no change), a per-target frame id and which frame it supersedes (#26). The README has a "Screenshot cost" section with advice per host.

### Fixed
- A blank capture that could not be rebuilt (#22) is captioned `blank-uncertain` and never supersedes the last usable frame or becomes the `changes: true` baseline.

## [0.6.0] - 2026-12-02

### Added
- Every image result (screenshot, zoom, changes crop, observe, `ax_tree` frames, clipboard image) shows an estimated token cost, for example `≈558 tokens (844×498 / 750, Claude-style estimate)` (#25). It's an estimate, not billed usage.
- `screenshot` and `observe` take `detail: "low"`, a 1024×576 preset for cheaper checking shots; clicks from that frame land, including `frame: "window"` (#25). The default size is unchanged.
- `PAOTUI_IMAGE_MAX_EDGE` (and the Claude Code "Image maximum edge" setting) caps every delivered image edge, for hosts that downscale anyway; 0 turns it off (#25).

### Fixed
- Window-coordinate input keeps the target's current frame size and its `changes: true` comparison frame, so a low frame stays low and the next delta is a crop.

## [0.5.0] - 2026-12-02

### Added
- `screenshot` takes `changes: true` (#23). It returns only the region that changed since the target's last full frame, with its position in the input frame, or no image when nothing changed. It falls back to a full frame when there is no earlier frame, the window size changed, or most of it changed. In a Notepad check the follow-up image dropped from 844×498 (≈558 tokens) to 89×28 (≈4 tokens).
- `ax_tree` takes `format: "frames"` (#24). Large trees come back as dense PNG pages, with refs at the start of each line, only when that costs fewer estimated tokens than text for the same nodes; otherwise text is returned with both estimates. Pages wrap at 100 columns, stay at most 1568 px, and are capped at 12, with a note on how to get the rest. An Excel tree of 1,381 nodes costs 42% fewer estimated tokens as frames.
- `capabilities` reports a tool-schema fingerprint, so agents can tell which build is running.

### Fixed
- Window screenshots of GPU-drawn windows (Electron, Chromium) no longer come back as one flat colour (#22). When no other window covers the target, `screenshot` and `observe` rebuild the frame from screen pixels at its bounds; otherwise they keep the original and say why. Display input frames are not changed.

## [0.4.1] - 2026-12-01

### Changed
- The README, agent rules, server instructions and `click` description no longer promise that input leaves the user's screen alone. A new README section, "When paotui interrupts", lists the cases that interrupt the user (takeover, front-window calls, dialogs, holds, requests to the user) and the agent (Escape, refusals, waits and session resets).

## [0.4.0] - 2026-12-01

### Changed (breaking: new name)
- The plugin is now **paotui** (跑腿, an errand runner in Taiwan): plugin and marketplace `paotui@paotui` (was `computer@claude-computer`), MCP server `paotui`, repository `zznabil/paotui` (GitHub redirects the old URL). Tool names change from `mcp__plugin_computer_computer__*` to `mcp__plugin_paotui_paotui__*`, and in agy from `computer_computer` to `paotui_paotui`: update allow-lists. The tools and their behaviour are unchanged.
- Environment variables are `PAOTUI_*`. The old `COMPUTER_*` names still apply when the new one is unset, and `capabilities` names the one in use.
- The standalone data folder is `~/.cache/paotui`. Until the new data folder has a `settings.json`, the server reads the one under the old plugin id (`~/.cache/claude-computer`, Claude Code's `computer-claude-computer`, agy's `plugin_data/computer`). The addon downloads again once into the new folder.
- New icon and banner, rendered by `scripts/make-art.mjs` (was `make-icon.mjs`); the diagrams use the same earth colours. Release archives are `paotui-<version>.zip` and `.tar.gz`.

### Changed
- Desktop addon `@oh-my-pi/pi-natives` 19.2.1 → 19.3.0. Desktop-target clicks, holds, drags and wheel go through Windows `SendInput` directly; a native memory growth with new `AbortSignal` objects is fixed. The Windows limits in `docs/upstream-notes.md` (#3, #4, #5, #7) stay open upstream.
- A screenshot of a locked session on Windows names the causes (locked or disconnected session, UAC secure desktop) and says the frame confirms nothing until the session is back.

### Added
- A whole-window `ax_find` slower than 1 s adds a hint to pass `within`.
- `ax_find` takes `within`: the ref of a container to search instead of the whole window. In a 250-control window, a search inside a 20-control group takes 70 to 75 ms instead of 1,360 to 1,440 ms, with the same results.
- `list_applications` takes `limit` (default 50). An unfiltered list (over 100 KB on a typical PC) is cut there, with a note naming `query`, `runningOnly` and `limit`.
- An unknown tool option lists the tool's valid options.
- A `WindowNotFound` error lists the open windows by app (focused app first), so the next call needs no `list_windows`. On a locked screen it says the list may be incomplete.

### Changed
- A value search with no match (`ax_find` with `value`) walks the tree once outside spreadsheet grids: 2,910 → 1,445 ms p50 on a 250-control window. Excel, LibreOffice Calc and Google Sheets keep the one retry for values that read empty right after a write.

### Fixed
- A click, drag, scroll or hold on an unknown window id with no screenshot frame says `WindowNotFound` and lists the open windows, instead of asking for a screenshot of a window that does not exist.
- A stale element ref error says to read the element again with `ax_tree` or `ax_find`, not the addon's `ax()/find()`.
- `open_application` errors name the `list_applications` tool instead of the addon's `apps.list()`.
- A keystroke to a XAML window (Windows 11 Notepad) in a session with no foreground window no longer suggests `element_press`, which fails there too; it says to use `element_set_value` for text and ask the user for keys or menus.
- A takeover or `raise_window` that Windows' foreground lock refuses ("refused to activate the exact target window; no input was sent" or "refused to raise window ... (foreground lock)") is retried twice, after 250 ms and 750 ms, and the reply says so. Before, the first refusal failed the call and the agent had to retry. If all retries are refused, the error names the window currently holding the foreground (id, title, app, pid), or notes when the foreground is an unlisted system picker/dialog or secure desktop. Other takeover errors, and any error that may have sent input, are not retried.
- A native error with no error code outside UI Automation (for example window enumeration on a locked screen) no longer claims that a control refused the action. On a locked session it says to unlock or reconnect, then retry.

## [0.3.3] - 2026-11-30

### Fixed
- **#3** A UI Automation call that never returns no longer wedges the server. AX calls have their own deadline; a stuck session is abandoned and the next call opens a new one. `list_windows`, `list_displays`, `list_applications`, `capabilities`, `clipboard_read` and `reset_session` never wait behind a stuck call. `reset_session` reports success with a warning when the old worker will not close. A read-only call that times out says nothing was sent.
- **#4** `element_press` and `menu_select` return once the modal dialog they opened appears, with its window id, instead of blocking for about 60 s and reporting `AxFailed`.
- **#2** A takeover keystroke that opens a dialog of the target app (Ctrl+H, Ctrl+T) is reported as sent and names the dialog, instead of `InputFailed: foreground changed during takeover`. Any input to a window that opens a window of the same app names it, also when focus was handed back.
- **#5** `element_set_value` falls back to clicking the field, select-all and typed keystrokes when the accessibility write does not stick (classic Win32 edit and combo boxes), then reads the value back.
- **#6** `type_text` presses Tab for `\t`, as it presses Enter for `\n`. It waits 100 ms after a Tab before the text that follows, so a busy grid does not drop that text's first character.
- **#7** A background `drag` reply says that apps which read the real pointer (Excel's fill handle) ignore it, and to rerun once with `takeover: true`. The native limit is in `docs/upstream-notes.md`.
- **#9** An `ax_find` with no match lists the other windows of the target's process (popups, menus, dialogs) to search next, in an embedded text resource; the text reply stays pure JSON.
- **#10** Every `target` accepts `window:<id>`; `raise_window` accepts `target` as an alias of `id`.
- **#11** `click`, `move_mouse`, `drag`, `scroll` and `hold_mouse` take `frame: "window"`: pixels from the window's top-left corner, no screenshot needed. A plain left `element_click` whose point is covered presses the element through accessibility instead.

### Added
- `ax_find` option `exact`; exact title/value matches always come first (#8).
- `docs/upstream-notes.md`: native addon limits with repros.

## [0.3.2] - 2026-11-27

### Fixed
- `element_focus` no longer reports success when the element does not hold keyboard focus: it now fails with `FocusUnconfirmed` after reading the element back.
- Windows UI Automation errors that ended in the OS text of error code 0 ("The operation completed successfully.") now say the control refused the action or is not reachable through UI Automation.

## [0.3.1] - 2026-11-26

### Added
- Addon drift check: `node scripts/check-addon-drift.mjs` lists every place that names the pinned oh-my-pi addon (`server/native.mjs`, the six `package.json` leaves, the CI cache key, `NOTICE`, README) and compares the leaves with npm `latest`. Exit 1 on a mismatch or newer upstream version, 2 when npm is unreachable; `--offline` checks only the local pins.
- Weekly `Addon drift` workflow runs the check and opens one issue on drift (no duplicates). It never changes the pin itself.
- `test/drift.test.mjs`: the check passes on the repo as shipped and fails on a broken pin.

## [0.3.0] - 2026-11-26

### Added
- `hold_keys` and `hold_mouse`: hold keys or a mouse button for 0–100 seconds, then release before the call returns, as omp's `holdKeys` and `holdMouse`. Duration is validated before anything is sent; `takeover: refuse` refuses them like other input. The call deadline grows by the hold time, so a 100 s hold is not cut off by a short `call_timeout_ms`.
- `list_windows` option `wait` (0–10000 ms): polls every 100 ms and returns as soon as a window matches, as omp's `window({ wait })`.
- `test/live-hold.mjs`: live check of all three on a scratch WinForms window; it works while the screen is locked.

### Changed
- 33 tools (12 read-only, 21 action).


## [0.2.0] - 2026-11-26

### Added
- Native Antigravity CLI (`agy`) plugin in the same repository: `.antigravity-plugin/plugin.json`, `mcp_config.json` and `rules/AGENTS.md`. No conversion step.
- Host detection and a shared data folder: `CLAUDE_PLUGIN_DATA` (Claude Code), `PLUGIN_DATA` (agy), else `~/.cache/claude-computer`.
- `settings.json` in the plugin data folder for `takeover`, `max_width`, `max_height`, `call_timeout_ms` and `install_timeout_ms`. Environment variables win over it.
- `capabilities` reports `serverVersion`, host, data folder, settings and where each setting came from.
- Plugin icon (`assets/icon.png`), generated by `scripts/make-icon.mjs`.
- `test/live-agy.mjs`: agy itself drives a scratch Notepad round-trip.
- CI on Linux, Windows and macOS, manifest checks for both hosts, and a tag-driven release workflow.

### Changed
- `menu_items` is no longer marked read-only: on macOS, reading a menu first makes its window key.
- The `refuse` takeover setting now refuses the same calls as oh-my-pi, including raise actions and, on macOS, calls that open a menu.
- Tool calls and the first-run addon install have hard timeouts. The native session closes when the host disconnects or on SIGINT/SIGTERM.
- `list_windows` prefers exact app names, and `open_application` takes `app` and `reveal` (macOS).

## [0.1.0] - 2026-11-26

### Added
- Claude Code plugin with one MCP server and 31 tools: displays and windows, screenshots, accessibility trees with element refs, element actions, background-first native input, clipboard and capabilities.
- Backed by the prebuilt oh-my-pi desktop addon (`@oh-my-pi/pi-natives` 19.2.1, MIT), installed on first use.
