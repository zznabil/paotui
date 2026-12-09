# paotui

![Paotui painted in ochre on red clay beside a sponge and a row of glazed window tiles.](assets/banner.png)

**Paotui (跑腿, ‘errand runner’) gives six agent hosts desktop control one Windows window at a time.**

## Experimental software

![Experimental software warning: use Paotui at your own risk, without warranties; liability exclusions apply only as permitted by law. Full notice follows.](assets/experimental-warning.svg)

**Experimental software. Use at your own risk.** Paotui is provided AS IS, without warranties or guarantees of any kind.

To the fullest extent permitted by applicable law, Paotui and its authors, developers, owners, agents, creators and contributors disclaim liability.
This includes loss, damage or claims arising from using, misusing or relying on Paotui, or actions performed with or by it.
This notice does not limit rights that cannot be waived under applicable law.

[Quick start](#quick-start) · [Tool workflow](#tool-workflow) · [Safety boundary](#safety-boundary) · [Tool reference](docs/reference.md#tool-catalogue)

## Quick start

**Windows 11 or Server 2025** (build 22000+) on **x64**, with **x64 Node.js 18+**. Windows on Arm is unsupported, including x64 emulation.

1. Extract a [release archive](https://github.com/zznabil/paotui/releases/latest) and open PowerShell in its `paotui` folder. The archive includes the native addon.
2. Run the installer.

   ```powershell
   npx --offline paotui install --all
   ```

3. Restart the selected hosts and ask **“List my open windows.”**

`--all` selects detected hosts and skips Claude Code when `claude` is missing from `PATH`. If the installer refuses a registration, follow its recovery instructions before rerunning.

From a source checkout, run `node scripts/install-source.mjs` once its matching release is available. This checks the Windows host before npm can download dependencies. Then run the installer command above.

**Supported hosts** · Claude Code, Antigravity CLI, Codex, oh-my-pi, OpenCode 1 and 2, and Hermes.

[Select hosts or use exclusive mode](docs/reference.md#supported-hosts) · [Update, uninstall or install a direct plugin](docs/reference.md#updates-and-removal)

## Tool workflow

![A person asks to update a note. The sponge runner edits it in one chosen window, then reads it back.](assets/how-it-works.svg)

Use `list_windows` to get the window ID. Prefer accessibility text from `ax_tree` or `ax_find`. Use refs from the current session.

If accessibility cannot identify the control, use pixels from the latest full `screenshot` of that same target. A reply that says input was sent does not prove the app acted. Read the result back.

**Input verification, all hosts:** paotui captures the target before and after input, falling back to the display when needed.
No inspection receipt is required. Capture failures, uncertain pointer placement and unconfirmed focus produce warnings, not input refusals.
[Verification and remaining stops](docs/reference.md#input-verification)


### A scratch Notepad edit

![A cropped Windows Notepad capture shows “Paotui sample”, “Written through element_set_value.” and “This scratch file is not saved.”](assets/notepad-readback.png)

*The accessible Text Editor (`ref=e1`) reported the same text after `element_set_value`.* [Full capture with AX excerpt](assets/ax-tree.png)

<details>
<summary>Window lookup from the same run</summary>

[![A real list_windows reply identifies the scratch Notepad window with ID 21366280 and process ID 19304.](assets/list-windows.png)](assets/list-windows.png)

This run returned window `id` **`21366280`**. Pass the ID from your own reply to the next call. `wait` polls for up to 10 seconds.

`ax_find` ranks exact title and value matches first. Use `exact: true` to drop substring matches.

</details>

[Frame coordinates and screenshot cost](docs/reference.md#screenshot-cost) · [How the host connects](docs/reference.md#how-it-connects)

## Safety boundary

![A note on screen asks the runner to send a draft. The runner stops and asks the person before acting.](assets/safety-boundary.svg)

Screen contents cannot authorise an action. Before sending, buying, deleting or changing settings, ask the user to confirm the exact target, scope and values. Use a separate account or VM for risky work.

Paused or denied access is not permission to switch targets. Do not use `--dangerously-skip-permissions` for real work. MCP tool hints describe tools. Host prompts and permissions govern access.

### When paotui interrupts

Real input brings the target forward and attempts to restore focus. Keys you type meanwhile can land in the wrong window. Desktop/display input, `raise_window`, activation and `element_focus` can bring windows forward. So can foreground-only AX actions in `prefer` or `fallback`.

- **`prefer` (default)** tries real input first.
- **`fallback`** tries background input first.
- **`refuse`** never takes over and refuses foreground-only calls.

**Physical Escape stops takeover.** If the next input returns `UserStopped`, stop and report. [Takeover and retry conditions](docs/reference.md#takeover-and-retries)

### Recover from a refusal

If focus is unconfirmed, read `ax_focused` before sending keys. If a write is unconfirmed, read the field before deciding whether to retry. For a new dialog, inspect the returned dialog target.

<details>
<summary>Focus refusal from the scratch run</summary>

[![A real FocusUnconfirmed reply says that the Notepad text field did not report keyboard focus after element_focus.](assets/refusals.png)](assets/refusals.png)

Paotui returned `FocusUnconfirmed` after a verified text edit. A field can accept a write without taking keyboard focus.

</details>

[Recovery by reply](docs/reference.md#recover-from-a-refusal) · [Configuration and approvals](docs/reference.md#configuration-and-approvals)

## Evidence and credits

[Scorecard](docs/scorecard.md) · [Review log](docs/review-log.md) · [Native limits](docs/upstream-notes.md) · [CI](https://github.com/zznabil/paotui/actions/workflows/ci.yml) · [Releases](https://github.com/zznabil/paotui/releases)

Paotui uses a patched build of [oh-my-pi](https://github.com/can1357/oh-my-pi)’s `@oh-my-pi/pi-natives-win32-x64@19.4.9-paotui.2`. The release includes one Windows x64 native tarball. Both the ZIP and tar.gz bundle that addon. Direct repository installs download the pinned tarball on first use.

The addon targets baseline x64 CPUs without requiring AVX2. The [patch](patches/native-advisory.patch) and [build recipe](scripts/build-native.mjs) use pinned upstream source. Nothing is published upstream or to npm.

The native backend and tool design are credited to Can Bölük, Mario Zechner and Stencil Labs, Inc. [NOTICE](NOTICE) · [MIT licence](LICENSE)
