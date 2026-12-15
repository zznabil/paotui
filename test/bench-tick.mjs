// Small-change benchmark: one counter digit changes on an otherwise idle owned WebView2
// fixture, and nothing else moves. It separates latency stages and checks that a
// fresh read never returns pixels from before the change.
// Usage: node test/bench-tick.mjs [--reps 12] [--only app|press] [--out file.json]
// --only app sends no input at all: use it while the user holds the foreground.
// Records timings, counts and read-back text only; frames are never saved.
//
// Stages (wall clock, Date.now in the page, the server and this client, one machine):
//   dispatch    tool call sent -> page click handler ran
//   app         click handler ran -> next frame committed (rAF + task; approximate)
//   observe     frame committed -> start of the capture tick that showed the change
//   capture     capture tick start -> frame ready (enumerate, capture, decode, diff)
//   transport   frame ready -> header received by this client over the private pipe
//   verify      independent accessibility read of the counter text
//   inference   not measured: no model is in this loop
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startServer, textOf } from "./client.mjs";
import { connectLive } from "../scripts/live-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((out, v, i, all) => (v.startsWith("--") ? [...out, [v.slice(2), all[i + 1]]] : out), []));
const reps = Number(args.reps ?? 12);
const GAP = 3137; // past the 1.5 s fast window; not a multiple of the 500 ms idle tick, so changes sweep its phase
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stats = xs => {
	const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
	if (!s.length) return { n: 0 };
	const q = p => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
	return { n: s.length, p50: q(0.5), p95: q(0.95), min: s[0], max: s.at(-1) };
};
const sdk = (() => {
	const cache = path.join(process.env.NUGET_PACKAGES || path.join(homedir(), ".nuget", "packages"), "microsoft.web.webview2");
	return readdirSync(cache).map(v => path.join(cache, v)).find(d => existsSync(path.join(d, "lib/net462/Microsoft.Web.WebView2.WinForms.dll")));
})();
const scratch = mkdtempSync(path.join(tmpdir(), "paotui-tick-"));
const children = [];
const fixture = (title, mode) => {
	const page = `${pathToFileURL(path.join(here, "fixtures", "speed.html")).href}#${mode}`;
	const c = spawn("powershell.exe", ["-NoProfile", "-STA", "-File", path.join(here, "scorecard-webview2.ps1"), "-NoActivate", "-Title", title, "-Page", page, "-Profile", path.join(scratch, title), "-Sdk", sdk], { stdio: "ignore", windowsHide: true });
	children.push(c);
	return c;
};

const server = startServer({ PAOTUI_NATIVE_FILE: process.env.PAOTUI_NATIVE_FILE, PAOTUI_AUDIT_WINDOW_ONLY: "1", PAOTUI_DATA_DIR: path.join(scratch, "data") });
await server.init();
const call = async (name, a = {}) => {
	const t0 = performance.now();
	const r = await server.call(name, a);
	const ms = performance.now() - t0;
	let json;
	for (const c of r.content ?? []) if (c.type === "text") try { json ??= JSON.parse(c.text); } catch {}
	if (r.isError) throw new Error(`${name}: ${textOf(r).slice(0, 400)}`);
	return { r, ms, json, text: textOf(r) };
};
const owned = async (child, title) => (await call("list_windows", { title, wait: 10000 })).json.find(w => w.pid === child.pid && w.title === title);
const waitFind = async (target, q) => {
	for (let i = 0; i < 100; i++) { const r = await call("ax_find", { target, ...q, limit: 1 }); if (r.json?.[0]) return r.json[0]; await sleep(100); }
	throw new Error(`no ${JSON.stringify(q)}`);
};
const readLog = async target => {
	const rows = (await call("ax_find", { target, title: "tick ", limit: 100 })).json ?? [];
	const out = new Map();
	for (const row of rows) {
		const m = /tick (\d+) r=(\d*) c=(\d+) p=(\d+)/.exec(row.title ?? "");
		if (m) out.set(+m[1], { received: m[2] ? +m[2] : undefined, changed: +m[3], painted: +m[4] });
	}
	return out;
};
const readCount = async target => Number(/Count (\d+)/.exec((await call("ax_find", { target, title: "Count ", limit: 1 })).json?.[0]?.title ?? "")?.[1]);
const hits = (region, scale, rect) => {
	const x = region.x * scale, y = region.y * scale, w = region.width * scale, h = region.height * scale;
	return x < rect.x + rect.width && x + w > rect.x && y < rect.y + rect.height && y + h > rect.y;
};

const out = { reps, gapMs: GAP, when: new Date().toISOString(), node: process.version };
const tag = `paotui-tick-${process.pid}`;
let liveSocket;
try {
	const pressChild = fixture(`${tag}-press`, "tick");
	const autoChild = fixture(`${tag}-auto`, `tick-${GAP}`);
	const pw = await owned(pressChild, `${tag}-press`);
	const aw = await owned(autoChild, `${tag}-auto`);
	const pid = String(pw.id), aid = String(aw.id);
	const bumpBtn = await waitFind(pid, { role: "button", title: "Bump" });
	const label = async (win, id) => {
		const n = await waitFind(id, { title: "Count " });
		// Window-relative label box with a small margin for anti-aliasing.
		return { x: n.x - win.x - 4, y: n.y - win.y - 4, width: n.width + 8, height: n.height + 8 };
	};
	const plabel = await label(pw, pid), alabel = await label(aw, aid);

	const started = await call("live_start", { target: pid, stream: true });
	const stream = started.r.content.map(c => { try { return JSON.parse(c.text); } catch { return undefined; } }).find(x => x?.stream)?.stream;
	await call("live_start", { target: aid });
	const frames = [];
	liveSocket = await connectLive(stream.pipe, stream.token, h => {
		if (h.type === "frame") frames.push({ target: String(h.target), seq: h.seq, startedAt: h.startedAt, at: h.at, received: Date.now(), regions: h.regions ?? [], scale: h.window ? h.window.width / h.width : 1 });
	});
	const frameFor = (target, rect, after) => frames.find(f => f.target === target && f.startedAt >= after && f.regions.some(r => hits(r, f.scale, rect)));

	// A. Input-driven change on an idle window: press Bump, nothing else moves.
	const press = [];
	let expected = await readCount(pid);
	const pressRef = bumpBtn.ref;
	for (let i = 0; i < (args.only === "app" ? 0 : reps); i++) {
		await sleep(GAP);
		const before = await call("live_frame", { target:pid, image:"none", maxAgeMs:0 });
		const sent = Date.now();
		let r;
		try { r = await call("element_press", { ref: pressRef }); }
		catch (error) {
			if (!/refused|must be in the foreground|BackgroundUnavailable/.test(error.message)) throw error;
			out.pressUnavailable = "Windows refused foreground delivery before input; no retry or foreground-lock workaround was used";
			break;
		}
		const replied = Date.now();
		const fresh = await call("live_frame", { target:pid, image:"none", maxAgeMs:0 });
		expected++;
		let f;
		for (let k = 0; k < 100 && !(f = frameFor(pid, plabel, sent)); k++) await sleep(10);
		const v0 = performance.now();
		const seen = await readCount(pid);
		const verifyMs = performance.now() - v0;
		await sleep(300); // No further input or application timer on this fixture.
		const silent = await call("live_frame", { target:pid, image:"none", maxAgeMs:0 });
		const afterSilence = await readCount(pid);
		const log = (await readLog(pid)).get(expected);
		const unrelated = f ? f.regions.filter(r => !hits(r, f.scale, plabel)).length : undefined;
		press.push({
			ok: seen === expected && afterSilence === expected && !!f && fresh.json.seq > before.json.seq && silent.json.seq >= fresh.json.seq,
			count: seen, afterSilence, beforeSeq:before.json.seq, freshSeq:fresh.json.seq, silentSeq:silent.json.seq, freshReadMs:fresh.ms,
			expected, pressMs: r.ms, replyAfterSendMs: replied - sent,
			dispatch: log?.received - sent, app: log ? log.painted - log.received : undefined,
			observe: f && log ? f.startedAt - log.painted : undefined, capture: f ? f.at - f.startedAt : undefined,
			transport: f ? f.received - f.at : undefined, sendToClient: f ? f.received - sent : undefined,
			verify: verifyMs, unrelatedRegions: unrelated,
		});
	}

	// B. App-made change on an idle window, no input. Each change gets one of three
	// treatments in turn: "passive" (no read: pure detection by the capture schedule),
	// "default" (live_frame with the 100 ms age bound) or "unbounded" (any confirmation
	// since the last input: the behaviour without a bound). Reads land 20-200 ms after
	// the change. A read is stale when it returns a frame older than the first frame
	// that showed the change.
	const auto = [];
	await sleep(GAP);
	const variants = [];
	const offsets = [20, 60, 120, 200];
	for (let i = 0; i < (args.only === "press" ? 0 : reps * 3); i++) variants.push(["passive", "default", "unbounded"][i % 3]);
	for (const [i, variant] of variants.entries()) {
		const due = Math.ceil((Date.now() + 300) / GAP) * GAP;
		const offset = offsets[Math.floor(i / 3) % offsets.length];
		await sleep(due + offset - Date.now());
		const t0 = performance.now();
		const lf = variant === "passive" ? undefined : await call("live_frame", { target: aid, image: "none", ...(variant === "unbounded" ? { maxAgeMs: 600000 } : {}) });
		const readMs = lf ? performance.now() - t0 : undefined;
		await sleep(800);
		const f = frameFor(aid, alabel, due - 5);
		const log = [...(await readLog(aid)).values()].find(e => e.changed >= due - 5 && e.changed < due + 500);
		auto.push({
			variant, offset, readMs, returnedSeq: lf?.json?.seq, changeSeq: f?.seq, detected: !!f,
			stale: f && lf ? lf.json?.seq < f.seq : undefined,
			observe: f && log ? f.startedAt - log.painted : undefined, capture: f ? f.at - f.startedAt : undefined,
			transport: f ? f.received - f.at : undefined, changeToClient: f && log ? f.received - log.painted : undefined,
			unrelatedRegions: f ? f.regions.filter(r => !hits(r, f.scale, alabel)).length : undefined,
		});
	}
	const finalCount = await readCount(aid);
	const finalLog = await readLog(aid);

	const pick = (rows, k) => stats(rows.map(r => r[k]));
	out.press = {
		success: press.filter(r => r.ok).length, of: press.length,
		stagesMs: Object.fromEntries(["dispatch", "app", "observe", "capture", "transport", "sendToClient", "replyAfterSendMs", "verify"].map(k => [k, pick(press, k)])),
		unrelatedRegions: press.reduce((n, r) => n + (r.unrelatedRegions ?? 0), 0),
		inference: "not measured (no model in the loop)",
		rows: press,
	};
	const part = v => auto.filter(r => r.variant === v);
	out.appChange = {
		detected: auto.filter(r => r.detected).length, of: auto.length,
		finalCountReadBack: finalCount, finalCountLogged: Math.max(0, ...finalLog.keys()),
		passiveStagesMs: Object.fromEntries(["observe", "capture", "transport", "changeToClient"].map(k => [k, pick(part("passive"), k)])),
		unrelatedRegions: auto.reduce((n, r) => n + (r.unrelatedRegions ?? 0), 0),
		reads: Object.fromEntries(["default", "unbounded"].map(v => [v, { stale: part(v).filter(r => r.stale).length, of: part(v).length, readMs: pick(part(v), "readMs") }])),
		rows: auto,
	};
	const brief = { press: { ...out.press, rows: undefined }, appChange: { ...out.appChange, rows: undefined } };
	console.log(JSON.stringify(brief, null, 1));
	if (args.out) writeFileSync(args.out, `${JSON.stringify(out, null, "\t")}\n`);
} finally {
	try { liveSocket?.destroy(); } catch {}
	try { await call("live_stop", {}); } catch {}
	server.close();
	for (const c of children) try { execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(c.pid)], { stdio: "ignore", windowsHide: true }); } catch {}
	await sleep(500);
	try { rmSync(scratch, { recursive: true, force: true }); } catch {}
}
