# Paotui reference

[Back to the README](../README.md)

## How it connects

The agent host calls the Node.js MCP server over stdio. The oh-my-pi native addon uses a probe session for window listing and a main session for accessibility, capture and input.

## Supported hosts

The installer and server require Windows 11 or Server 2025 on x64 with x64 Node.js. Windows on Arm, including x64 emulation, is unsupported.

| Host | Registration | `--exclusive` disables |
| :--- | :--- | :--- |
| Claude Code (`claude`) | User skills-directory plugin, MCP and rules; refuses unmanaged paotui registrations | Not applicable |
| Antigravity CLI (`agy`) | User plugin, MCP and rules; preserves an existing direct server’s permission namespace | Not applicable |
| Codex (`codex`) | Local marketplace plugin, skill and TOML MCP registration | Both OpenAI-bundled computer-use plugins |
| oh-my-pi (`omp`, 19.4.8+) | User plugin, skill, blocking observation verification and MCP registration | `computer.enabled` |
| OpenCode 1 and 2 (`opencode`) | Local plugin, guidance and JSONC MCP registration | Not applicable |
| Hermes (`hermes`) | User plugin, skill and YAML MCP registration | `computer_use` on all platforms |

Installer-managed hosts share `%LOCALAPPDATA%\paotui`. It keeps disabled servers disabled and leaves unrelated settings alone.

Install for all detected hosts with `npx --offline paotui install --all`, or name the hosts you want.

```powershell
npx --offline paotui install claude agy codex omp opencode hermes
```

Use `--exclusive` to disable the alternate desktop tools listed above for Codex, oh-my-pi and Hermes.

```powershell
npx --offline paotui install codex omp hermes --exclusive
```

## Updates and removal

| Situation | What to do |
| :--- | :--- |
| Upgrade the shared install | Run `install --all` from the newer archive and restart the hosts. |
| Duplicate or unmanaged registration | Remove the unwanted registration using the refusal’s instructions, then rerun; or keep the existing plugin. |
| `--exclusive` refuses a disabled server | Rerun without `--exclusive` to keep existing tool access. |
| Settings disagree during migration | Align the named settings and rerun. The installer keeps the previous files. |
| Hermes reports a shared YAML alias or merge | Expand the named alias or merge into explicit values and rerun. |
| Uninstall one host | Run `uninstall <host>`. Only managed edits are restored, including exclusive settings. Overlaps leave the file intact; follow the refusal. |
| Direct Claude Code plugin | Run `claude plugin marketplace add zznabil/paotui`, then `claude plugin install paotui@paotui`. To update, run `claude plugin marketplace update paotui` then `claude plugin update paotui@paotui`. Restart. |
| Direct Antigravity plugin | Run `agy plugin install https://github.com/zznabil/paotui`. Before updating, close `agy` sessions and rerun the install. Remove with `agy plugin uninstall paotui`. |

Backups remain under `%LOCALAPPDATA%\paotui\backups`. Direct repository plugins download the pinned Windows x64 addon on first use. If migrating from `computer@claude-computer`, remove it and update the allow-lists.

To uninstall from oh-my-pi only, run the following command.

```powershell
npx --offline paotui uninstall omp
```

## Takeover and retries

- `prefer` (default) tries real input first. If activation is refused before input or there is no foreground window to restore, it tries background input once.
- If background input is unavailable after an activation refusal, `prefer` can retry real input after 250 ms, then 750 ms if still safe.
- `fallback` tries background first. If background is unavailable before sending input, it tries real input.
- `refuse` never takes over and refuses foreground-only calls.

Physical Escape stops takeover. The next input call reports `UserStopped`, and so does every input call that was already queued behind it; nothing of theirs is sent. Stop and report.

Real input brings the target forward and attempts to restore focus. Keys you type meanwhile can land in the wrong window.

Desktop/display input, `raise_window`, activation and `element_focus` can bring windows forward; so can foreground-only AX actions in `prefer` or `fallback`.

## Input verification

Verification reports evidence; it does not grant permission or block input.
All hosts receive before/after captures of the target, with display fallback when the window cannot be captured.
Each capture phase has one 750 ms deadline on a reused, separate worker, so a broken capture cannot hold the input worker.

| Verification state | Result |
| :--- | :--- |
| Capture unavailable, covered or timed out | Warning and display fallback; input continues even if both captures fail. |
| Pointer hit-test or focus cannot confirm the intended recipient | Warning; input continues and may reach another control or window. |
| Before/after pixels identical | Outcome unconfirmed; no automatic replay. |
| Physical Escape or takeover `refuse` | The existing stop or refusal remains in force. |

No host requires an inspection receipt or verification extension before input.
Audit images are evidence only: their dimensions never replace the requested input coordinate frame.
Native delivery errors, invalid targets, OS permissions, locked-screen checks and host approvals remain errors.
Do not treat a warning as proof that the intended app acted, and do not retry uncertain delivery automatically.


## Recover from a refusal

Read the tool reply first. For a confirmed pre-send refusal, resolve the named cause before retrying once. If the outcome is uncertain, read back the target state before deciding what to do. Stop and report after `UserStopped`.

| Reply or observation | Recovery |
| :--- | :--- |
| `StaleRef`, reset or AX timeout | Re-read the target and get fresh refs and frames. |
| `FocusUnconfirmed` | Read `ax_focused` before sending keys. |
| `ValueUnconfirmed` | Re-read the field to check whether the value changed. A Chromium reply names the failed watcher `check` and its timings for diagnosis. |
| `ForegroundLockTimeout` | Ask the user to bring the exact target forward, then inspect it again. |
| `FocusRestore` | The action ran but Windows refused to return the foreground; inspect the foreground and tell the user before continuing. |
| Locked session, UAC or elevated window | Ask the user to resolve the named block. Do not bypass it. |
| Hidden Chromium tab Close | Select the specified tab with `element_press` (`action: "select"`), confirm it is active, then get its visible Close from `ax_element` with `children: true`. |
| Background drag has no effect | Verify no change, then retry once with `takeover: true`. |

## Tool catalogue

| Category | Tools |
| :--- | :--- |
| Inspect (15 read-only) | `capabilities`, `list_displays`, `list_windows`, `list_applications`, `screenshot`, `observe`, `ax_tree`, `ax_find`, `ax_element`, `ax_element_at`, `ax_focused`, `clipboard_read`, `live_start`, `live_frame`, `live_stop` |
| Act on elements (6) | `element_press`, `element_set_value`, `element_focus`, `element_click`, `element_type`, `element_press_keys` |
| Native input (8) | `click`, `move_mouse`, `drag`, `scroll`, `type_text`, `press_keys`, `hold_keys`, `hold_mouse` |
| Guarded batches (2) | `run_sequence`, `gesture` |
| Other (6) | `menu_items`, `menu_select`, `raise_window`, `open_application`, `clipboard_write`, `reset_session` |

Holds accept 0–100 seconds. `type_text` maps `\t` to Tab and `\n` to Enter. `element_press` accepts default action aliases (`AXInvoke`, `AXPress`, `invoke`, `press`) and named Windows actions.

## Live perception, sequences and gestures

All three are opt-in. Existing tools and their replies are unchanged. [Measurements](speed.md)

| Need | What to use | Guarantees |
| :--- | :--- | :--- |
| Watch one window while acting | `live_start` → `live_frame` → `live_stop` | At most 4 windows. One frame kept per window; a newer frame supersedes it. Capture backs off to `idleMs` when nothing changes and pauses while input to that window is in flight. |
| Pixels after an action | `live_frame` (default `fresh: true`) | Returns only pixels confirmed after the last input to that window and at most `maxAgeMs` (default 100) before the call; an older confirmation captures again. Otherwise it fails with `StaleFrame`; it never returns older pixels. An idle window is captured every 500 ms, so the age bound is what catches a small change the app makes by itself. |
| Only what changed | `live_frame` with `sinceSeq` | A crop of the changed tiles when exactly one frame passed, else the full frame. `changedWindowRects` are window-frame rectangles. |
| Input from a live frame | `frame: "window"` with live pixels × `windowScale` | Live frames never replace the screenshot input frame or the before/after audit images. |
| Repeated lookups | `ax_find` with `cache: true` | Reuses a ref only after reading it again: same role, title, value rules and bounds, same window identity. On a miss it hit-tests the old position, then searches the window. Several matches are never cached, and input to the window drops its cached refs. A reused reply cannot show a second match that appeared elsewhere since; omit `cache` when that matters. |
| Several local steps in one call | `run_sequence` | Up to 50 steps with a receipt each. Every `find` searches the whole window (or its `within` container), so a duplicate target that appeared since an earlier lookup stops the step as `Ambiguous`. Checks Escape, cancellation, window, process and foreground before each step. Waits on live frames (or a short backoff) for postconditions. Stops at the first divergence and never repeats completed steps. |
| Drawing, placements, timed keys | `gesture` | `path`, `strokes`, `place` and `keys` in one call. Each step goes out once. Takeover steps hand focus back as single calls do. |
| Visual feedback beside MCP | `live_start` with `stream: true` | A random-name local named pipe, never a network listener. Clients MUST send the returned token first. Each client holds at most one unsent frame. [Client](../scripts/live-client.mjs) |

**Invalidation:** a move, resize, scale change, title change (navigation), another process behind the same id or a closed window starts a new epoch. It drops cached refs of that window and is listed in `live_frame` `invalidations`. Input to a window also drops its cached refs.

**Windows that stop answering:** before an accessibility read or action on a window or a ref, Paotui checks that the window's UI thread answers within 500 ms. If it does not, the call fails with `WindowUnavailable` and nothing is read or sent, instead of waiting for the app to recover or posting a click that would run later. Retry once the app responds.

**Speculation:** after a window settles, a separate read-only worker reads focus, dialogues of the same process, loading state and up to 16 visible controls (`prepared`). It never sends input. One preparation runs at a time. A read that takes longer than 400 ms is abandoned and its worker replaced.

**Approvals:** a `run_sequence` press or click on a control named like Send, Submit, Delete, Pay, Confirm or Install stops with `ApprovalRequired` before sending. Set `approved: true` on that step only when the user authorised that exact action. The name check is a backstop; it does not replace confirming other consequential actions with the user.

**Chromium writes in a sequence:** each write must hold for 250 ms in the value watcher. It MUST still read the same at least 400 ms after the write, just before the next step that may change it, or at the end. When Windows refuses the foreground for an accessibility write and nothing was sent, the sequence types the value instead and checks it the same way.

**Interruption:** physical Escape and client cancellation stop a sequence or gesture between steps. The native layer releases held buttons and keys. The reply lists completed steps; inspect before continuing.

**Foreground admission:** `run_sequence` with `requireForeground: true` requires an already-foreground target at native admission and retains per-step identity and activity checks. It issues no top-level activation request and refuses older addons that cannot enforce this. It cannot be combined with background-only steps. This is useful when foreground must not be borrowed: Windows can permit takeover but refuse subsequent hand-back after input. A `FocusRestore` error can therefore follow completed actions; inspect the completed-step receipts and never repeat those actions. The default borrowing path remains available and reports a failed hand-back as a refusal, not a successful restore.

## Accessibility reads

`ax_find` matches complete role names, ignoring case and separators. Use `tab` for an item, `tabgroup` for its container, or `table` for a table.
You can also use a control's reported native role, such as `TabItem`, `Edit`, `DataGrid` or `RadioButton`. The same role and limit rules apply to whole-window and `within` queries.

`ax_find` and `ax_element` expose `selected` as a Boolean and `checked` as `"false"`, `"true"` or `"mixed"` when the provider reports those states.
A missing field means the state is unavailable. `ax_focused` returns the confirmed focused element or `null`, without activating windows.

`element_press` reports normal delivery as sent. Read the target or inspect the new dialogue before deciding whether the action succeeded.
When no pointer point is confirmed, the warning distinguishes an unresolved hit from every checked point reaching another control.
For example, a WebView host surface does not confirm a hit on a control. Read the target's state before retrying.

## Screenshot cost

| Need | What to use |
| :--- | :--- |
| Small verification frame | `detail: "low"` fits within 1024×576. Estimate per image: width × height ÷ 750; model billing varies. |
| Check what changed | `changes: true` after a full frame returns a crop and its offset, text only if unchanged, or a new full frame when a crop is unsuitable. |
| Click in a screenshot | Use pixels in the latest full frame for that same target. A `region` zoom does not replace the input frame. |
| Click from AX bounds | AX bounds and `ax_element_at` use desktop pixels. Subtract the window’s `x,y` and use `frame: "window"` for window-local input without changing the screenshot baseline. |
| Resume after host compaction | Retain the short `Caption:` with frame ID, `supersedes` or `base`. The host controls whether it keeps pixels. Inspect again before acting. |
| Choose a target | Use a window `id` or `window:<id>`, `desktop`, `display:<id>`, `display:active`, or `display:all`. Desktop and display input uses the real pointer and keyboard. |

`reset_session`, native session replacement or restart discards affected refs and frames.

## Configuration and approvals

| Setting or host | Default or location | Effect |
| :--- | :--- | :--- |
| `takeover` | `prefer` | `fallback` tries background first; `refuse` never takes over. When supported, a call’s `takeover: false` requests background-only window input. |
| `max_width` / `max_height` | `1366` / `768` | Maximum screenshot dimensions for the normal frame. |
| `image_max_edge` | `0` (off) | Caps delivered image edges, including explicit dimensions. AX pages reflow or return text. |
| `ax_timeout_ms` | `30000` | Times out a stalled AX call and replaces its native session. |
| `call_timeout_ms` / `install_timeout_ms` | `120000` / `600000` | Tool call and first-run install deadlines in milliseconds. |
| Shared install | `%LOCALAPPDATA%\paotui\data\settings.json` | `PAOTUI_*` environment → legacy `COMPUTER_*` → settings → defaults. `capabilities` reports active sources. |
| Claude Code | `/plugin configure paotui@paotui` or `/config` | Clear numeric overrides with `-1` and takeover with `saved`; restart. Explicit MCP environment takes precedence. |
| Antigravity CLI | `PLUGIN_DATA/settings.json` for a direct plugin | Ignores `readOnlyHint`; use explicit tool approvals. |

[Exact approval names and direct-plugin options](https://github.com/zznabil/paotui/blob/v0.12.0/README.md) · [Host compaction commands](https://github.com/zznabil/paotui/blob/v0.12.0/README.md#screenshot-cost)

Leave screenshots and clipboard reads out of auto-allow lists if you want a prompt.

## Development checks

Build and validate the release on Windows x64. Both archive formats MUST contain the same files and bundle the pinned x64 addon. `SHA256SUMS` MUST list both archives and the x64 native tarball.

[Guarded source setup](../README.md#quick-start) · [Addon drift check](../scripts/check-addon-drift.mjs)

## Validate and publish a release

Tag pushes do not build or publish a release.

1. Run [Release](https://github.com/zznabil/paotui/actions/workflows/release.yml) on the approved default branch. Exact-commit CI and Release validation MUST pass.
2. Record the source SHA, validation run ID, artefact ID and SHA256 from the run summary. Download that exact artefact before it expires.
3. Verify its SHA256, `SHA256SUMS`, both archives and the bundled native bytes. Run fresh focused, native and owned live checks for a changed native binary.
4. After publication approval, send a `publish-release` [repository dispatch](https://docs.github.com/en/rest/repos/repos#create-a-repository-dispatch-event). In `client_payload`, supply `source_sha`, `validation_run_id`, `artifact_id` and `artifact_digest` as strings from the approved candidate.

GitHub loads [Publish release](https://github.com/zznabil/paotui/actions/workflows/publish-release.yml) from the default branch. The workflow checks out only the approved SHA and publishes the retained files without rebuilding them.

The workflow rechecks the current default branch and exact tip before creating the tag, creating the draft and publishing it. GitHub does not combine these reads and writes into one operation.

If publication stops after creating the tag or draft, inspect both before retrying. The workflow never moves a tag or overwrites a release or draft.
