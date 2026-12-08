# Upstream notes

| Native behaviour | Reproduction and effect | paotui response |
| :--- | :--- | :--- |
| [#3](https://github.com/zznabil/paotui/issues/3) UI Automation (UIA) blocks a worker | Excel → Home → Conditional Formatting → New Rule. `ax_tree` can stall the session; cancel does not interrupt the provider. | Time out via `ax_timeout_ms`, replace the blocked session and re-read. Listings use a separate session. |
| [#4](https://github.com/zznabil/paotui/issues/4) Invoke waits on a modal | Excel Find and Replace → Replace All opens a result box. `axPerform` can fail after about 60 s despite delivery. | `element_press` and `menu_select` watch for the new window. Use its returned ID rather than repeating input. |
| [#7](https://github.com/zznabil/paotui/issues/7) Excel ignores posted drags | Drag the fill handle from D1 “Jan” down with `fallback`. The call can say “sent” but no cells fill. | Verify the fill. If nothing changed, retry once with `takeover: true`. |
| [#5](https://github.com/zznabil/paotui/issues/5) Classic text setter does not stick | Format Cells → Custom → Type, Data Validation or Page Setup retains the old value after a native write. | `element_set_value` selects the old text, types the new value on supported classic controls and verifies readback. |
| [#2](https://github.com/zznabil/paotui/issues/2), [#5](https://github.com/zznabil/paotui/issues/5) No foreground to restore | `GetForegroundWindow()` is null in some remote or headless sessions. Takeover refuses before input. | `prefer` tries background input once; `fallback` already tries it first. If neither works, ask the user to bring the exact target forward. |
| [#27](https://github.com/zznabil/paotui/issues/27) Target integrity cannot be read | Reported on focused Hermes desktop, build 26300. An AppContainer grant does not establish the owner’s token type. | Read state with AX. If the window-input refusal leaves an action needed, focus the intended control and try `element_press` once. If the button itself refuses, verify and ask the user to act. |
| Unnamed WinForms TreeView items | `SysTreeView32` exposes unnamed `tree` entries; AX title and `treeitem` searches return `[]`. The .NET raw view showed only a `Pane`. | Inspect the tree; select the unnamed items in order or navigate with keys. Verify where focus lands. |
| Slow foreground-less WinForms tabs | `TabItem` default, `select` and `press` took 4,002–4,013 ms inside native `axPerform`; with foreground, 12–54 ms. | Verify selection. The server action watcher was not the delay. |
| [#39](https://github.com/zznabil/paotui/issues/39) Chromium Invoke can take foreground | In an owned Chromium app behind Notepad, direct UIA Invoke incremented the button counter and changed the foreground HWND. Addon `19.3.0` initially refused before input. | `prefer` and `fallback` verify and activate that window, retry once and hand back focus when safe. `refuse` does not activate it. |

**TL;DR:** These Windows observations separate native limits from paotui’s recovery steps.  
The initial Excel repros used addon `19.2.1` on build 26300. Later rows label their evidence; they do not establish that every fault still reproduces.

## Native follow-up

| Area | Upstream work or evidence limit |
| :--- | :--- |
| UIA walks and modal Invoke | Native time bounds or an abandonable worker; dispatch Invoke without waiting for a new dialog to close. |
| Posted drags and classic fields | Report `BackgroundUnavailable` when an app needs the real pointer; use verified Win32 control text and change notifications for supported fields. |
| No prior foreground | A native change could permit takeover and explicitly report that focus was not restored. |
| Target integrity | [Pinned `uipi_block` source (`19.4.9`)](https://github.com/can1357/oh-my-pi/blob/67e3ac158b31c811b126d7e0e201ce62c60001b7/crates/natives/src/desktop/win32/window.rs#L512-L564) · [oh-my-pi #21393](https://github.com/can1357/oh-my-pi/issues/21393). Improve the diagnostic while preserving higher-integrity and secure-desktop refusals. |

The Calculator live check verified the AX route after focus, not the Hermes token-query failure. Takeover uses the same native integrity check.  
[Full repro notes](https://github.com/zznabil/paotui/blob/v0.12.0/docs/upstream-notes.md) · Next: [Recover from a refusal](../README.md#recover-from-a-refusal).
