# Speed iteration 3: safe lookups, wedged windows and release preparation

This is the handoff at `a3b82d8`. See [iteration 4](speed-turn4.md) for fresh complete native bulk reads and the owner-launched foreground acceptance session.

**TL;DR:** Sequences no longer act on cached refs and hung windows are refused within about 0.5 s, but foreground acceptance and the native release still block 0.16.0.

## Scope and provenance

Windows 11 x64, Node 24.16.0. Only owned, non-activating WinForms and WebView2 fixtures ran; no foreground input, keyboard, mouse or physical Escape. Benches set `PAOTUI_TAKEOVER=refuse` and window-only audits. No model runs. Native results use a local optimised build of this branch's patch, not a published asset.

## Accessibility reuse

UI Automation gives no signal that proves a window's tree unchanged. Events are asynchronous, providers may omit them, and pixels miss accessibility-only changes. A cached ref can show that one element still matches, never that no second match or better-ranked match appeared elsewhere. Automatic reuse with full-search results is therefore not achievable from the client side, and it is not enabled.

| Path | Behaviour now |
| :--- | :--- |
| Default `ax_find` | Full search, unchanged. |
| `run_sequence` `find` | Full search of the window or its `within` container on every step. Before, steps reused refs cached by earlier lookups, including a plain `ax_find`. A duplicate that appeared since could then be pressed instead of stopping as `Ambiguous`. |
| `ax_find` `cache: true` | Explicit opt-in reuse, as before. Input to the window now drops its cached refs. Its description states that a reused reply cannot show a new duplicate elsewhere. |

The cost is one full search per sequence step: 60–66 ms on the fixtures, more in large windows. A faster full search keeps these semantics. In one exploratory run on a 72-node WebView2 fixture, one bulk UI Automation read with cached properties took 19–26 ms, against 59–75 ms for a node-by-node walk (n=5, managed client). The native search reads more properties per node than that experiment did, so this is a lower bound, not a projected result.

## Wedged providers

One fixture blocks its own UI thread for 25 s after start; a second stays healthy. Raw results: [before (head binary)](../test/speed-results/claude-wedged-before-95e1696.json), [after](../test/speed-results/claude-wedged-turn3.json), [cancel before the server change](../test/speed-results/claude-wedged-server-before.json).

| Check, n=1 each | Before | After |
| :--- | :--- | :--- |
| `ax_find` on the hung window | Blocked 23.9 s | `WindowUnavailable` in 518 ms; nothing read |
| `element_press` by a ref read before the hang | Blocked 24.1 s; the click ran when the app recovered | `WindowUnavailable` in 2.0 s (500 ms check plus the bounded audit capture); nothing sent |
| Cancel a queued `run_sequence` stuck in its audit capture | Reply after 349 ms | Reply after 1.6 ms; nothing sent |
| Server processes after `live_stop` | 3 | 2, equal to the baseline |
| Healthy window during the hang | `ax_find` 18 ms | `ax_find` 19 ms |
| Foreground, late actions | Unchanged; no late action after a refusal | Unchanged; counter still 0 after recovery |

The native check sends `WM_NULL` with `SMTO_ABORTIFHUNG` and waits at most 500 ms before window-root reads, every ref-based read or action, UI Automation pattern actions and posted button clicks. `WM_NULL` does nothing, so a late answer is harmless. A thread that hangs after the check passes can still delay the call until the server's 30 s accessibility deadline; that narrow race remains.

A native regression test covers refusal and no late click: a fixture thread stops answering for 1.5 s. A test-isolation fault in an earlier native test is also fixed: two tests registered the same window class, so one failed when the suite ran single-threaded.

## Cancellation and Escape

| Change | Check |
| :--- | :--- |
| Physical Escape refuses every input call already queued behind the stopped one, not just the next call. New calls run after the stop is reported. | Unit test: of three queued presses, one runs and two are refused; a later press runs. Fails without the change. |
| A client cancel during the before- or after-input audit capture ends that capture at once and discards its possibly stuck worker. | Unit tests: reply under 100 ms (647 ms without the change) and worker discarded. |

## Release preparation

The patch changed the native code, but the build still stamped `19.4.9-paotui.2`. That identity is already published with other bytes. This branch now names `19.4.9-paotui.3` and release `v0.16.0` in every pin, with a `[0.16.0]` changelog section. `check-manifests --tag v0.16.0` and the offline drift check pass, and the regenerated patch applies to pristine upstream `67e3ac15`. Nothing is published. Source installs of this branch will request the `v0.16.0` asset, which exists only after an approved release.

## Remaining release gates

1. Agent: obtain owner permission and an owned foreground handoff, then rerun all seven task families, clock, throughput, Enter, cancellation races and input-driven digit latency on the final head, as [iteration 2](speed-turn2.md) requires.
2. Agent: obtain physical Escape evidence. A hard hand-back bound while a provider wedges mid-lease is still unproven in the foreground.
3. Agent: decide with the owner whether sequence lookups may stay at full-search cost, or schedule the native bulk-read search and compare its results with the current walk.
4. Agent: run Release on the approved default branch, then verify and publish `19.4.9-paotui.3` with v0.16.0 under the documented promotion steps. Upstream drift to 19.6.1 (issue #98) is separate.
