// Live perception, lookup, interruption and resource checks on owned WebView2 fixtures.
// Usage: node test/bench-live.mjs [--reps 10] [--out file.json]
// It records timings, counts and read-back text only; frames are never saved.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startServer, textOf } from "./client.mjs";
import { connectLive } from "../scripts/live-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((out, v, i, all) => (v.startsWith("--") ? [...out, [v.slice(2), all[i + 1]]] : out), []));
const reps = Number(args.reps ?? 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stats = xs => {
	const s = [...xs].sort((a, b) => a - b);
	const q = p => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
	return { n: s.length, first: xs[0], p50: q(0.5), p95: q(0.95), min: s[0], max: s.at(-1) };
};
const sdk = (() => {
	const cache = path.join(process.env.NUGET_PACKAGES || path.join(homedir(), ".nuget", "packages"), "microsoft.web.webview2");
	return readdirSync(cache).map(v => path.join(cache, v)).find(d => existsSync(path.join(d, "lib/net462/Microsoft.Web.WebView2.WinForms.dll")));
})();
const scratch = mkdtempSync(path.join(tmpdir(), "paotui-live-"));
const children = [];
const fixture = (title, mode) => {
	const page = `${pathToFileURL(path.join(here, "fixtures", "speed.html")).href}#${mode}`;
	const c = spawn("powershell.exe", ["-NoProfile", "-STA", "-File", path.join(here, "scorecard-webview2.ps1"), "-NoActivate", "-Title", title, "-Page", page, "-Profile", path.join(scratch, title), "-Sdk", sdk], { stdio: "ignore", windowsHide: true });
	children.push(c);
	return c;
};
const ps = command => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true }).trim();
/** CPU seconds and working set (MiB) of the server and its child processes. */
const tree = pid => JSON.parse(ps(`$all = Get-CimInstance Win32_Process; $ids = @(${pid}); $more = $true; while ($more) { $kids = $all | Where-Object { $ids -contains $_.ParentProcessId -and -not ($ids -contains $_.ProcessId) } | ForEach-Object ProcessId; $more = [bool]$kids; $ids += $kids }; $p = Get-Process -Id $ids -ErrorAction SilentlyContinue; @{ cpu = ($p | Measure-Object CPU -Sum).Sum; ws = [math]::Round((($p | Measure-Object WorkingSet64 -Sum).Sum)/1MB,1); handles = ($p | Measure-Object HandleCount -Sum).Sum; processes = @($p).Count } | ConvertTo-Json -Compress`));
const moveWindow = (id, x, y) => ps(`Add-Type -Name W -Namespace B -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);'; [B.W]::SetWindowPos([IntPtr]${Number(id)}, [IntPtr]::Zero, ${x}, ${y}, 0, 0, 0x15) | Out-Null`);
const leftButtonDown = () => ps(`Add-Type -Name K -Namespace B -MemberDefinition '[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int v);'; [B.K]::GetAsyncKeyState(1) -band 0x8000`) !== "0";

const server = startServer({ PAOTUI_NATIVE_FILE: process.env.PAOTUI_NATIVE_FILE, PAOTUI_AUDIT_WINDOW_ONLY: "1", PAOTUI_DATA_DIR: path.join(scratch, "data") });
await server.init();
const call = async (name, { allowError, ...a } = {}) => {
	const t0 = performance.now();
	const r = await server.call(name, a);
	const ms = performance.now() - t0;
	let json;
	for (const c of r.content ?? []) if (c.type === "text") try { json ??= JSON.parse(c.text); } catch {}
	if (r.isError && !allowError) throw new Error(`${name}: ${textOf(r).slice(0, 400)}`);
	return { r, ms, json, text: textOf(r) };
};
const owned = async (child, title) => (await call("list_windows", { title, wait: 10000 })).json.find(w => w.pid === child.pid && w.title === title);
const waitFind = async (target, q) => {
	for (let i = 0; i < 100; i++) { const r = await call("ax_find", { target, ...q, limit: 1 }); if (r.json?.[0]) return r.json[0]; await sleep(100); }
	throw new Error(`no ${JSON.stringify(q)}`);
};
const foreground = async () => (await call("list_windows", {})).json.find(w => w.focused)?.id;
const padStatus = async id => {
	const m = /strokes (\d+) points (\d+) labels (\d+) fills (\d+)(?: placements (\d+))?/.exec((await call("ax_find", { target: id, title: "strokes ", limit: 1 })).json?.[0]?.title ?? "");
	return m && { strokes: +m[1], points: +m[2], labels: +m[3], fills: +m[4], placements: +(m[5] ?? 0) };
};

const out = { reps, when: new Date().toISOString() };
const tag = `paotui-live-${process.pid}`;
let liveSocket;
try {
	const canvasChild = fixture(`${tag}-canvas`, "canvas");
	const draftChild = fixture(`${tag}-draft`, "draft");
	const canvas = await owned(canvasChild, `${tag}-canvas`);
	const draft = await owned(draftChild, `${tag}-draft`);
	const cid = String(canvas.id), did = String(draft.id);
	// Side by side: the draft fixture must not cover the canvas.
	moveWindow(did, canvas.x + canvas.width + 20, canvas.y);
	const pad = await waitFind(cid, { title: "Drawing pad" });
	await waitFind(did, { role: "button", title: "Save draft" });
	const ox = pad.x - canvas.x, oy = pad.y - canvas.y;

	// A. Lookups: full search vs validated cache.
	const full = [], cached = [], via = [];
	for (let i = 0; i < reps; i++) full.push((await call("ax_find", { target: did, role: "button", title: "Save draft", exact: true })).ms);
	for (let i = 0; i < reps; i++) {
		const r = await call("ax_find", { target: did, role: "button", title: "Save draft", exact: true, cache: true });
		cached.push(r.ms);
		via.push(/cache: (\w+)/.exec(JSON.stringify(r.r.content))?.[1]);
	}
	out.lookup = { full: stats(full), cached: stats(cached.slice(1)), firstCachedCall: cached[0], via };

	// B. Idle resource cost before and with live perception.
	const before = tree(server.pid);
	await sleep(3000);
	const idle0 = tree(server.pid);
	const started = await call("live_start", { target: cid, stream: true });
	const stream = started.r.content.map(c => { try { return JSON.parse(c.text); } catch { return undefined; } }).find(x => x?.stream)?.stream;
	const arrivals = [];
	liveSocket = await connectLive(stream.pipe, stream.token, header => { if (header.type === "frame") arrivals.push({ seq: header.seq, at: performance.now(), regions: header.regions, scale: header.window ? header.window.width / header.width : 1 }); });
	await sleep(2500); // past the fast window after start
	const live0 = tree(server.pid);
	await sleep(5000);
	const live1 = tree(server.pid);
	out.resources = {
		withoutLive: { cpuPct: +(((idle0.cpu - before.cpu) / 3) * 100).toFixed(1), wsMiB: idle0.ws, handles: idle0.handles, processes: idle0.processes },
		liveIdle: { cpuPct: +(((live1.cpu - live0.cpu) / 5) * 100).toFixed(1), wsMiB: live1.ws, handles: live1.handles, processes: live1.processes },
	};
	if (args["background-only"]) {
		out.backgroundOnly = true;
		await call("live_stop", {});
		const stopped = tree(server.pid);
		out.resources.afterStop = { wsMiB:stopped.ws, handles:stopped.handles, processes:stopped.processes };
	} else {

	// C. After input: delta arrival over the pipe and fresh reads through MCP.
	const fg0 = await foreground();
	const delta = [], freshRead = [], warmRead = [], gestureMs = [];
	let focusChanges = 0;
	for (let i = 0; i < reps; i++) {
		const y = oy + 20 + (i % 10) * 25;
		const g = await call("gesture", { target: cid, kind: "strokes", frame: "window", strokes: [[{ x: ox + 20, y }, { x: ox + 60, y: y + 5 }, { x: ox + 100, y }]] });
		gestureMs.push(g.ms);
		const done = performance.now();
		const known = arrivals.length;
		const f = await call("live_frame", { target: cid, image: "none" });
		freshRead.push(f.ms);
		const w = await call("live_frame", { target: cid, image: "none", fresh: false });
		warmRead.push(w.ms);
		for (let k = 0; k < 50 && arrivals.length === known; k++) await sleep(10);
		const first = arrivals.slice(known)[0];
		if (first) delta.push(first.at - done);
		if ((await foreground()) !== fg0) focusChanges++;
		await sleep(150);
	}
	const status = (await call("capabilities")).json.live.watching[0];
	out.live = {
		gestureCall: stats(gestureMs), deltaAfterReply: stats(delta), freshReadAfterInput: stats(freshRead), metadataRead: stats(warmRead),
		captureMsAvg: status.stats.captureMsAvg, decodeMsAvg: status.stats.decodeMsAvg, ticks: status.stats.ticks, changes: status.stats.changes,
		prepares: status.stats.prepares, prepareMsAvg: status.stats.prepareMsAvg, focusChanges, framesOverPipe: arrivals.length,
	};
	const busy = tree(server.pid);
	out.resources.liveActive = { wsMiB: busy.ws, handles: busy.handles, processes: busy.processes };

	// D. Invalidation on a move: cached refs and live pixels of the old epoch are dropped.
	await call("ax_find", { target: cid, title: "Drawing pad", cache: true });
	const epoch0 = (await call("live_frame", { target: cid, image: "none", fresh: false })).json.epoch;
	moveWindow(cid, canvas.x + 40, canvas.y + 20);
	await sleep(400);
	const moved = await call("live_frame", { target: cid, image: "none", sinceEpoch: epoch0 });
	const after = await call("ax_find", { target: cid, title: "Drawing pad", cache: true });
	out.invalidation = { reasons: moved.json.invalidations.map(x => x.reasons.join("+")), epochBefore: epoch0, epochAfter: moved.json.epoch, lookupAfterMove: /cache: (\w+)/.exec(JSON.stringify(after.r.content))?.[1] };
	moveWindow(cid, canvas.x, canvas.y);
	await sleep(400);

	// E. Interruption: cancel a slow freehand stroke mid-gesture; the button must be released.
	const pad2 = await waitFind(cid, { title: "Drawing pad" });
	const ox2 = pad2.x - canvas.x, oy2 = pad2.y - canvas.y;
	const interrupt = [];
	let released = 0;
	for (let i = 0; i < Math.min(5, reps); i++) {
		const s0 = await padStatus(cid);
		const job = server.start("gesture", { target: cid, kind: "path", frame: "window", speed: 150, start: { x: ox2 + 30, y: oy2 + 40 + i * 40 }, segments: [{ type: "line", x: ox2 + 500, y: oy2 + 40 + i * 40 }] });
		await sleep(400);
		const t0 = performance.now();
		server.cancel(job.id);
		const r = await job.reply;
		const replyMs = performance.now() - t0;
		await sleep(300);
		// When the drawing stopped: the last live frame after the cancel whose changes touch the pad
		// (the title bar repaints when focus is handed back, which is not drawing).
		const inPad = a => a.regions?.some(r => {
			const x = r.x * a.scale, y = r.y * a.scale, w = r.width * a.scale, h = r.height * a.scale;
			return x < ox2 + pad2.width && x + w > ox2 && y < oy2 + pad2.height && y + h > oy2;
		});
		const lastChange = arrivals.filter(a => a.at > t0 && inPad(a)).at(-1);
		interrupt.push({ ms: replyMs, pixelsStopMs: lastChange ? lastChange.at - t0 : 0, error: !!r.isError, text: textOf(r).split("\n")[0].slice(0, 120) });
		await sleep(200);
		const s1 = await padStatus(cid);
		if (!leftButtonDown() && s1.strokes === s0.strokes + 1) released++;
	}
	out.interruption = { cancelToReply: stats(interrupt.map(x => x.ms)), cancelToPixelsStop: stats(interrupt.map(x => x.pixelsStopMs)), released, of: interrupt.length, replies: interrupt.map(x => x.text) };

	// F. Throughput: 24 placements in one gesture call.
	const p0 = await padStatus(cid);
	const place = await call("gesture", { target: cid, kind: "place", frame: "window", grid: { x: ox2 + 40, y: oy2 + 60, cols: 12, rows: 2, dx: 40, dy: 80 } });
	const summary = place.r.content.map(c => { try { return JSON.parse(c.text); } catch { return undefined; } }).find(x => x?.kind === "place");
	// Background route on Chromium content: does a takeover: false stroke land?
	const b0 = await padStatus(cid);
	const bg = await call("gesture", { target: cid, kind: "strokes", frame: "window", takeover: false, strokes: [[{ x: ox2 + 30, y: oy2 + 250 }, { x: ox2 + 200, y: oy2 + 250 }]], allowError: true });
	await sleep(300);
	out.background = { callMs: bg.ms, error: bg.r.isError ? bg.text.slice(0, 200) : undefined, strokeLanded: (await padStatus(cid)).strokes === b0.strokes + 1 };
	const placed = await padStatus(cid);
	out.throughput = { placements: 24, verifiedPlacements: placed.placements - p0.placements, callMs: place.ms, actionsPerSecond: summary?.actionsPerSecond, stepMs: summary?.stepMs, takeover: summary?.takeover, labelsUnchanged: placed.labels === p0.labels };
	// G. Overlap: an animating owned window covers the watched canvas. Its pixels must not leak
	// into the canvas frames, and the frames must carry the covered flag.
	const coverChild = fixture(`${tag}-cover`, "slow-600000");
	const cover = await owned(coverChild, `${tag}-cover`);
	moveWindow(String(cover.id), canvas.x + 20, canvas.y + 20);
	await sleep(1500);
	const seq0 = (await call("live_frame", { target: cid, image: "none" })).json.seq;
	await sleep(2000);
	const overlapped = (await call("live_frame", { target: cid, image: "none" })).json;
	out.overlap = { framesWhileCovered: overlapped.seq - seq0, covered: overlapped.covered };
	try { execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(coverChild.pid)], { stdio: "ignore", windowsHide: true }); } catch {}
	await call("live_stop", {});
	const stopped = tree(server.pid);
	out.resources.afterStop = { wsMiB: stopped.ws, handles: stopped.handles, processes: stopped.processes };
	}
} catch (error) {
	if (!/refused.*activat|must be in the foreground|BackgroundUnavailable/.test(error.message)) throw error;
	out.unavailable = "Windows refused foreground delivery; remaining input-dependent checks were not run and no workaround was used";
	process.exitCode = 2;
} finally {
	liveSocket?.destroy();
	server.close();
	for (const c of children) try { execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(c.pid)], { stdio: "ignore", windowsHide: true }); } catch {}
	await sleep(500);
	try { rmSync(scratch, { recursive: true, force: true }); } catch {}
}
if (args.out) writeFileSync(args.out, JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
