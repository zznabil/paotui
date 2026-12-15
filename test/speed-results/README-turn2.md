# Second-turn evidence

**TL;DR:** Use the strict and background-only receipts for current acceptance; exploratory input speed is not release acceptance.

| Evidence | Files |
| :--- | :--- |
| Pinned historical comparison, five trials per task | `codex-baseline-c2bef51.json`, `codex-first-turn-7c9ee84.json`, `codex-comparison-manifest.json` |
| Strict input refusal and current read-only lookup | `codex-strict-candidate.json`, `codex-strict-live.json`, `codex-strict-enter.json` |
| Final passive one-digit changes, six samples per treatment | `codex-passive-head.json` |
| Final native geometry, interior pixels and occlusion | `codex-capture-final-head.json` |
| Final background-only lookup, scoped preparation and worker cleanup | `codex-background-head.json` |
| Same-title/different-process guards and cancellation before/after | `codex-background-guards.json`, `codex-background-guards-final.json` |
| Binary/source hashes, gate counts and limits | `codex-head-manifest.json` |

Other `codex-*` files are retained exploratory runs, including failures and rejected trials. A filename containing `final` does not override this index. The earlier capture trial exposes a crop error. The 75 ms paced clock still misses a label and is not retained as an implementation choice. The earlier final-manifest records a failed input-tick run whose output file was never created; the later strict tick receipt records the unavailable input stage explicitly.

All scripts run local native or MCP operations on owned fixtures. They invoke zero models. `turns`, `modelTurns` and `estimatedPlannerTurns` describe hypothetical planner grouping, not measured inference. The old Enter receipt corrects its original `modelCalls: 1` label transparently; no model ran.

Unrelated foreground titles are omitted from error strings; fixture identities, timings, errors and outcomes remain. No pixels are saved. Full interpretation and the owned-foreground handoff procedure are in [the second-turn report](../../docs/speed-turn2.md).
