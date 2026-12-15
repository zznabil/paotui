// Wedged-provider cleanup on owned, non-activating WinForms fixtures. No foreground input.
// One fixture's UI thread stops answering by itself (test/fixtures/hung-form.ps1); a second
// fixture stays healthy. Checks that reads and a guarded sequence against the hung window are
// bounded, that cancellation replies promptly, that nothing is delivered late when the window
// recovers, that other windows stay usable and that live perception releases its workers.
// Usage: PAOTUI_NATIVE_FILE=<addon> node test/bench-wedged.mjs [--out file.json]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, textOf } from "./client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((out, v, i, all) => (v.startsWith("--") ? [...out, [v.slice(2), all[i + 1]]] : out), []));
const HANG_MS = Number(args.hang ?? 25000);
const dir = mkdtempSync(path.join(tmpdir(), "paotui-wedged-"));
const title = `paotui-wedged-${process.pid}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ps = command => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true }).trim();
const tree = pid => JSON.parse(ps(`$all = Get-CimInstance Win32_Process; $ids = @(${pid}); $more = $true; while ($more) { $kids = $all | Where-Object { $ids -contains $_.ParentProcessId -and -not ($ids -contains $_.ProcessId) } | ForEach-Object ProcessId; $more = [bool]$kids; $ids += $kids }; $p = Get-Process -Id $ids -ErrorAction SilentlyContinue; @{ ws = [math]::Round((($p | Measure-Object WorkingSet64 -Sum).Sum)/1MB,1); handles = ($p | Measure-Object HandleCount -Sum).Sum; processes = @($p).Count } | ConvertTo-Json -Compress`));
const server = startServer({ PAOTUI_NATIVE_FILE: process.env.PAOTUI_NATIVE_FILE, PAOTUI_AUDIT_WINDOW_ONLY: "1", PAOTUI_TAKEOVER: "refuse", PAOTUI_DATA_DIR: path.join(dir, "data") });
await server.init();
const json = r => { for (const c of r.content ?? []) try { return JSON.parse(c.text); } catch {} };
const timed = async (name, a) => { const t = performance.now(); const r = await server.call(name, a); return { r, ms: +(performance.now() - t).toFixed(1), error: r.isError ? textOf(r).split("\n")[0].slice(0, 200) : undefined }; };
const state = i => readFileSync(path.join(dir, `${i}.txt`), "utf8");
const children = [];
const out = { when: new Date().toISOString(), hangMs: HANG_MS, modelCalls: 0, scope: "background accessibility and capture only; no foreground input" };
try {
	const front = json(await server.call("list_windows", {})).find(w => w.focused);
	children.push(spawn("powershell.exe", ["-NoProfile", "-STA", "-File", path.join(here, "fixtures/hung-form.ps1"), "-Title", `${title}-hung`, "-StateFile", path.join(dir, "0.txt"), "-DelayMs", "6000", "-HangMs", String(HANG_MS)], { stdio: "ignore", windowsHide: true }));
	children.push(spawn("powershell.exe", ["-NoProfile", "-STA", "-File", path.join(here, "fixtures/hung-form.ps1"), "-Title", `${title}-ok`, "-StateFile", path.join(dir, "1.txt"), "-DelayMs", "3600000", "-HangMs", "0"], { stdio: "ignore", windowsHide: true }));
	let wins = [];
	for (let i = 0; i < 100; i++) {
		wins = json(await server.call("list_windows", { title })).filter(w => children.some(c => c.pid === w.pid));
		if (wins.length === 2 && existsSync(path.join(dir, "1.txt"))) break;
		await sleep(100);
	}
	assert.equal(wins.length, 2);
	const hung = String(wins.find(w => w.pid === children[0].pid).id), ok = String(wins.find(w => w.pid === children[1].pid).id);
	const find = target => ({ target, role: "button", title: "Local action", exact: true });
	const before = await timed("ax_find", find(hung));
	out.before = { find: before.ms };
	const ref = json(before.r)[0].ref;
	const base = tree(server.pid);
	await server.call("live_start", { target: hung });
	await server.call("live_start", { target: ok });
	out.live = { started: tree(server.pid) };
	for (let i = 0; i < 200 && !state(0).startsWith("hung"); i++) await sleep(50);
	assert.match(state(0), /^hung/);
	await sleep(500);
	const t0 = performance.now();

	// A guarded press on the hung window, cancelled by the client: prompt reply, no late delivery.
	const job = server.start("run_sequence", { target: hung, steps: [{ action: "press", find: { role: "button", title: "Local action", exact: true } }] });
	await sleep(400);
	const tc = performance.now();
	server.cancel(job.id);
	const cancelled = await job.reply;
	out.cancelledSequence = { replyMs: +(performance.now() - tc).toFixed(1), isError: !!cancelled.isError, text: textOf(cancelled).split("\n")[0].slice(0, 200) };
	const okAfterCancel = await timed("ax_find", find(ok));
	out.healthyFindAfterCancel = { ms: okAfterCancel.ms, error: okAfterCancel.error };

	// A direct press by a ref read before the hang: refused or bounded, never delivered late.
	const press = await timed("element_press", { ref });
	out.hungPress = { ms: press.ms, error: press.error };

	// Reads against the hung window are bounded; other windows stay usable meanwhile.
	const listing = timed("list_windows", {});
	const hungFind = await timed("ax_find", find(hung));
	out.hungFind = { ms: hungFind.ms, error: hungFind.error };
	out.listWindowsDuringHang = { ms: (await listing).ms };
	const okFind = await timed("ax_find", find(ok));
	out.healthyFindAfter = { ms: okFind.ms, error: okFind.error };
	const frame = await timed("live_frame", { target: ok, image: "none" });
	out.healthyLiveFrame = { ms: frame.ms, error: frame.error };

	const ts = performance.now();
	await server.call("live_stop", {});
	out.liveStopMs = +(performance.now() - ts).toFixed(1);
	await sleep(1000);
	out.afterStop = tree(server.pid);
	out.baseline = base;

	// Let the hung window recover, then prove nothing ran late.
	for (let i = 0; i < 600 && !state(0).startsWith("awake"); i++) await sleep(100);
	out.recoveredAfterMs = +(performance.now() - t0).toFixed(0);
	await sleep(1500);
	out.hungFinalState = state(0);
	out.healthyFinalState = state(1);
	out.lateDelivery = !/Actions 0$/.test(state(0));
	const again = await timed("ax_find", find(hung));
	out.findAfterRecovery = { ms: again.ms, error: again.error, found: json(again.r)?.length };
	const last = json(await server.call("list_windows", {})).find(w => w.focused);
	out.foregroundUnchanged = String(last?.id) === String(front?.id) && last?.pid === front?.pid;
	console.log(JSON.stringify(out, null, 1));
	if (args.out) writeFileSync(args.out, `${JSON.stringify(out, null, 1)}\n`);
} finally {
	server.close();
	for (const c of children) try { execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(c.pid)], { stdio: "ignore", windowsHide: true }); } catch {}
	try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
