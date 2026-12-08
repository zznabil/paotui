// MCP scorecard: one number (0-100) for how well a server build serves agents
// on a real desktop. Every check observes the effect through a separate
// observer server (this repo's code), never through the reply of the server
// under test. Own apps only: an isolated Excel (/x) on a throwaway workbook in
// %TEMP% and other disposable fixtures; no screenshot reaches a model.
// Weights, budgets and how to read the result: docs/scorecard.md.
//
// Usage: node test/scorecard.mjs [--server <repo root>] [--label <name>]
//          [--runs 5] [--stall-runs 2] [--only a,b] [--out <file>]
//          [--stress-tab N] (adds N unscored Tab+text runs under UIA load)
//          [--escape-gate] [--isolated-clipboard] [--desktop quiet|contention|diagnostic]
//          [--owned-window-capture] [--foreground-handoff]
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { pngDimensions } from "../server/blank.mjs";
import { inputActions } from "../server/input-audit.mjs";
import { estimateImageTokens } from "../server/image-cost.mjs";
import { excelCommand, excelOwnership } from "./scorecard-excel.mjs";
import { OwnedForegroundError } from "./owned-window-foreground.mjs";
import { startProcessInventory } from "./scorecard-processes.mjs";
import { scorecardV2, V2_BUDGETS } from "./scorecard-v2.mjs";
import { failureAfterObservation, matchesObservedCell, refusalNote, scorecardNotes, windowListing } from "./scorecard-checks.mjs";
import { recordActivity, scoreMetrics, startActivity, successfulForegroundRetries, summarizeActivity } from "./scorecard-metrics.mjs";
import { loadedAddonVersion, machineMetadata } from "./scorecard-machine.mjs";

if (process.platform !== "win32" && !process.argv.includes("--rescore")) {
	console.log("skipped: the scorecard drives Excel on Windows");
	process.exit(0);
}

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
	const i = argv.indexOf("--" + name);
	return i >= 0 ? argv[i + 1] : fallback;
};
const serverRoot = path.resolve(opt("server", here));
const RUNS = Number(opt("runs", 5));
const STALL_RUNS = Number(opt("stall-runs", 2));
const STRESS_TAB = Number(opt("stress-tab", 0));
const ESCAPE = argv.includes("--escape-gate");
const desktopMode = opt("desktop", "diagnostic");
if (!["quiet", "contention", "diagnostic"].includes(desktopMode)) throw new Error("Unknown desktop scenario");
const ONLY = desktopMode === "contention" ? new Set(["press_keys_dialog"]) : opt("only") ? new Set(opt("only").split(",")) : null;
const webview2WriteOnly = ONLY?.size === 1 && ONLY.has("webview2_set_value");
const ownedWindowCapture = argv.includes("--owned-window-capture");
const foregroundHandoff = argv.includes("--foreground-handoff");
if (foregroundHandoff && (desktopMode !== "diagnostic" || !ownedWindowCapture))
	throw new Error("--foreground-handoff requires --owned-window-capture in diagnostic mode");
class LiveInputStopped extends Error {}
const ownedPids = new Set();
const git = (...a) => {
	try {
		return execFileSync("git", a, { cwd: serverRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
};
const LABEL = opt("label", git("rev-parse", "--short", "HEAD") ?? path.basename(serverRoot));
const buildCommit = opt("build-commit", git("rev-parse", "HEAD"));
const OUT = opt("out", path.join(here, "test", "scorecard-results", LABEL + ".json"));
const EXCEL = "C:\\Program Files\\Microsoft Office\\Root\\Office16\\EXCEL.EXE";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ps = cmd => execFileSync("powershell.exe", ["-NoProfile", "-Command", cmd], { encoding: "utf8" }).trim();
/** Whether a top-level window has WS_EX_TOPMOST (a topmost window stays above a topmost cover made before it). */
const isTopmost = hwnd =>
	ps("Add-Type -Name T -Namespace W -MemberDefinition '[DllImport(\"user32.dll\")] public static extern int GetWindowLong(System.IntPtr h, int i);'; ([W.T]::GetWindowLong([System.IntPtr]" + Number(hwnd) + ", -20) -band 8) -ne 0") === "True";

// ---------- MCP client ----------
let measured;
const loadedAddons = new Set();
function startServer(root, track = false) {
	// The observer can foreground its own fixture while the server under test reproduces #60 in refuse mode.
	const env = { ...process.env };
	if (webview2WriteOnly) env.PAOTUI_TAKEOVER = track ? "refuse" : "fallback";
	if (ownedWindowCapture) {
		const guard = new URL("./owned-window-capture.mjs", import.meta.url).href;
		env.PAOTUI_FIXTURE_WINDOW_PREFIX = `paotui-${process.pid}-`;
		env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${guard}`].filter(Boolean).join(" ");
	}
	const child = spawn(process.execPath, [path.join(root, "server", "index.mjs")], { stdio: ["pipe", "pipe", track ? "pipe" : "ignore"], windowsHide: true, env });
	if (child.pid) ownedPids.add(child.pid);
	if (track) createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", line => {
		const version = loadedAddonVersion(line);
		if (version) loadedAddons.add(version);
	});
	let buf = "";
	let next = 1;
	let disconnected;
	const pending = new Map();
	const disconnect = reason => {
		disconnected = { error: { message: reason } };
		for (const complete of pending.values()) complete(disconnected);
		pending.clear();
	};
	child.on("error", error => disconnect(error.message));
	child.on("exit", (code, signal) => disconnect(`server exited (${code ?? signal})`));
	child.stdin.on("error", error => disconnect(error.message));
	child.stdout.on("data", d => {
		buf += d;
		let i;
		while ((i = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, i);
			buf = buf.slice(i + 1);
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			pending.get(msg.id)?.(msg);
			pending.delete(msg.id);
		}
	});
	const request = (method, params, ms = 140_000) =>
		new Promise(resolve => {
			if (disconnected) return resolve(disconnected);
			const id = next++;
			const timer = setTimeout(() => {
				pending.delete(id);
				resolve({ timedOut: true });
			}, ms);
			pending.set(id, msg => {
				clearTimeout(timer);
				resolve(msg);
			});
			child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
		});
	return {
		pid: child.pid,
		init: () => request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "scorecard", version: "1" } }),
		/** Resolves {ms, isError, text, content, timedOut}; stops an owned run on input failure. */
		async call(name, args = {}, ms) {
			if (track && measured) measured.calls++;
			const t0 = Date.now();
			const msg = await request("tools/call", { name, arguments: args }, ms);
			const elapsed = Date.now() - t0;
			const r = msg.result ?? { isError: true, content: [{ type: "text", text: msg.error?.message ?? "no result" }] };
			const content = r.content ?? [];
			const text = msg.timedOut ? "client timeout" : content.filter(c => c.type === "text").map(c => c.text).join("\n");
			if (ownedWindowCapture && (/UserStopped:/.test(text) || (r.isError && inputActions.has(name))))
				throw new LiveInputStopped(`${name}: ${text}`);
			let tokens = Math.ceil((JSON.stringify({ name, arguments: args }).length + text.length) / 4);
			const images = content.filter(c => c.type === "image");
			let pixels = 0;
			for (const block of images) {
				const size = pngDimensions(Buffer.from(block.data, "base64"));
				if (size) {
					pixels += size.width * size.height;
					tokens += estimateImageTokens(size.width * size.height);
				}
			}
			if (track && measured) {
				measured.tokens += tokens;
				measured.images += images.length;
				measured.pixels += pixels;
				measured.requestedTakeovers += Number(args.takeover === true);
				measured.fallbackTakeoverReplies += Number(/ran in takeover because/.test(text));
				if (!r.isError) measured.reportedForegroundRetries += successfulForegroundRetries(text);
			}
			return { ms: elapsed, isError: !!r.isError, text, content, tokens, timedOut: !!msg.timedOut };
		},
		kill() {
			try {
				execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
			} catch {}
		},
	};
}
const parse = r => {
	try {
		return JSON.parse(r.text);
	} catch {
		return undefined;
	}
};

// ---------- servers ----------
let ob; // observer: checks effects and sets up state
let ut; // the server under test
async function restartUt() {
	if (ut && measured) measured.harnessRestarts++;
	ut?.kill();
	ut = startServer(serverRoot, true);
	return ut.init();
}

// ---------- the isolated Excel ----------
const dir = opt("rescore") ? undefined : mkdtempSync(path.join(os.tmpdir(), "cc-scorecard-"));
const wbName = "scorecard-" + process.pid + ".xlsx";
const wbPath = dir && path.join(dir, wbName);
const DRAG_COLS = ["J", "K", "L", "M", "N", "O", "P", "Q", "R", "S"];
let panel, panelWin;
let excel, excelCleanup, excelCreated, excelFixtureCommand, retainedTemp;
let xl; // {id, pid, x, y, width, height}

// ---------- observer helpers ----------
const WINDOW_LIMIT = 500;
const windows = async () => windowListing(await ob.call("list_windows", { limit: WINDOW_LIMIT }), WINDOW_LIMIT);
async function wait(probe, ms = 5200) {
	const end = Date.now() + ms;
	do {
		const result = await probe();
		if (result) return result;
		await sleep(100);
	} while (Date.now() < end);
}
async function cell(name) {
	return (parse(await ob.call("ax_find", { target: xl.id, title: name, exact: true, limit: 1 })) ?? [])[0];
}
async function obFind(target, q) {
	return parse(await ob.call("ax_find", { target, ...q })) ?? [];
}
const closeExtras = () => excel.closeExtras();
async function openExcelDialog(title, open) {
	const expected = await excel.expectDialog(title);
	if (!expected) return {};
	const call = await open();
	const dialog = await excel.waitDialog(expected, 3000);
	return { call, dialog };
}
async function fixtureExcelDialog(title, control, ...args) {
	const expected = await excel.expectDialog(title);
	if (!expected) return undefined;
	// Excel can block ExecuteMso until a modal closes, so observe its HWND concurrently.
	return excel.dispatchDialog(expected, () => excelFixtureCommand("OpenDialog", "-Control", control, ...args));
}
async function select(name) {
	const c = await cell(name);
	if (c) await ob.call("element_click", { ref: c.ref });
	await sleep(150);
	return !!c;
}

// ---------- recording ----------
/**
 * Actions run and reported but left out of the score, with why. The #11 occlusion
 * error never reproduced here (docs/scorecard.md, round 5), so the check cannot
 * tell a broken build from a fixed one.
 */
const UNSCORED = {
	appcontainer: "ownership unprovable on the shared desktop",
	ax_frames: "AX image cost and decoder ref recall are report only",
	multi_monitor_dpi: "requires multiple displays and is report only",
	escape_gate: "opt-in physical Escape gate, report only",
	// The calibration proves whether this fixture can distinguish the original GPU issue.
	gpu_blank: "Chrome and Brave also passed the pre-#22 calibration; this fixture has not qualified as an Electron proxy",
	type_text_tab_stress: "opt-in stress check for item I (--stress-tab N); a partial run, never part of the score",
	element_click_covered:
		"the #11 occlusion error does not reproduce on this machine: background, takeover, Shift (takeover fallback), activating and non-activating topmost covers and a same-process dialog all click through on v0.3.2 and HEAD",
};
const results = {};
/** Each action: budget (p95 target, ms) and the runs it records. */
function rec(name, budgetMs) {
	results[name] ??= { budgetMs, runs: [] };
	return results[name];
}
/**
 * One measured run. effect: did the real effect happen (observer)? honest: was the
 * reply true to it? A run with setup false is recorded as invalid, not as a failure.
 */
function record(name, budgetMs, { setup = true, call, effect, honest, expectedRefusal, note }) {
	const r = rec(name, budgetMs);
	if (!setup) return r.runs.push(failureAfterObservation({ note, calls: measured?.calls ?? 0 }));
	const timedOut = !!call?.timedOut || /^Timeout: /.test(call?.text ?? "");
	const ok = !timedOut && honest !== false && (expectedRefusal || (!!effect && !call?.isError));
	r.runs.push({
		ms: call?.ms,
		ok,
		expectedRefusal: !!expectedRefusal,
		falseFailure: !!call?.isError && !!effect && !expectedRefusal,
		falseSuccess: !call?.isError && !effect && !expectedRefusal,
		timedOut,
		reply: (call?.text ?? "").slice(0, 160),
		note: ok ? undefined : refusalNote(note, call?.text),
	});
}
const want = name => !ONLY || ONLY.has(name);

// ---------- actions ----------
const actions = {
	async list_windows() {
		const call = await ut.call("list_windows", {});
		const list = parse(call);
		record("list_windows", 200, { call, effect: Array.isArray(list) && list.some(w => w.id === xl.id) });
	},
	async capabilities() {
		const call = await ut.call("capabilities", {});
		const c = parse(call);
		record("capabilities", 300, { call, effect: !!c && typeof c === "object" && !!c.backend });
	},
	async ax_find_substring() {
		const call = await ut.call("ax_find", { target: xl.id, value: "Bold", limit: 1 });
		const n = parse(call);
		record("ax_find_substring", 5000, { call, effect: Array.isArray(n) && n[0]?.value === "Bold", note: "top hit " + JSON.stringify(n?.[0]?.value) });
	},
	async ax_find_exact() {
		const call = await ut.call("ax_find", { target: xl.id, value: "Bold", exact: true, limit: 5 });
		const n = parse(call);
		record("ax_find_exact", 5000, { call, effect: Array.isArray(n) && n.length > 0 && n.every(x => x.value === "Bold") });
	},
	async ax_find_empty() {
		const call = await ut.call("ax_find", { target: xl.id, value: "zz-no-such-value-qq", limit: 5 });
		const n = parse(call);
		record("ax_find_empty", 5000, { call, effect: Array.isArray(n) && n.length === 0, note: "text is not a JSON array: " + call.text.slice(0, 120) });
	},
	async type_text_tab(i) {
		const row = 2 + i;
		const tag = process.pid + "x" + i;
		const setup = await select("F" + row);
		const call = setup ? await ut.call("type_text", { target: xl.id, text: "Item" + tag + "\tPrice" + tag + "\n" }) : undefined;
		await sleep(300);
		const [f, g] = [await cell("F" + row), await cell("G" + row)];
		const effect = f?.value === "Item" + tag && g?.value === "Price" + tag;
		record("type_text_tab", 1000, { setup, call, effect, note: "F=" + JSON.stringify(f?.value) + " G=" + JSON.stringify(g?.value) });
		// #6 follow-up: a value search for text the observer just read in a cell.
		if (effect) {
			const parent = measured;
			measured = startActivity();
			try {
				const find = await ut.call("ax_find", { target: xl.id, value: "Item" + tag, limit: 3 });
				const n = parse(find);
				record("ax_find_value_hit", 5000, { call: find, effect: Array.isArray(n) && n.some(x => x.value === "Item" + tag), note: "value search missed a cell that reads it" });
			} catch (error) {
				rec("ax_find_value_hit", 5000).runs.push(failureAfterObservation({ note: error.message, calls: measured.calls }));
			} finally {
				(activity.ax_find_value_hit ??= []).push(recordActivity(measured, results.ax_find_value_hit.runs.at(-1)));
				measured = parent;
			}
		}
	},
	/**
	 * Item I stress (opt-in, --stress-tab N, never scored): the same Tab+text as type_text_tab while the
	 * observer queries the grid through UIA, as in a full run where the first character after a Tab was lost.
	 */
	async type_text_tab_stress(i) {
		// Excel exposes only visible cells; rows 6-35 of T:V are on screen and free, so runs reuse them in turn.
		const row = 6 + (i % 30);
		const tag = process.pid + "s" + i + "z";
		const setup = await select("T" + row);
		let load = true;
		const loader = (async () => {
			while (load) await ob.call("ax_find", { target: xl.id, value: "Bold", limit: 1 });
		})();
		const call = setup ? await ut.call("type_text", { target: xl.id, text: "Item" + tag + "\tPrice" + tag + "\tQty" + tag + "\n" }) : undefined;
		load = false;
		await loader;
		await sleep(300);
		// One value search reads the three cells (cell() per cell costs a full grid query each).
		const got = await obFind(xl.id, { value: tag, limit: 10 });
		const [f, g, h] = await Promise.all(["T", "U", "V"].map(async c => got.find(n => n.title === c + row) ?? (await cell(c + row))));
		const effect = f?.value === "Item" + tag && g?.value === "Price" + tag && h?.value === "Qty" + tag;
		record("type_text_tab_stress", 1000, { setup, call, effect, note: "T=" + JSON.stringify(f?.value) + " U=" + JSON.stringify(g?.value) + " V=" + JSON.stringify(h?.value) });
	},
	async press_keys_dialog() {
		const setup = await closeExtras();
		const { call, dialog } = setup ? await openExcelDialog(/^Find and Replace$/, () => ut.call("press_keys", { target: xl.id, keys: "ctrl+h" })) : {};
		record("press_keys_dialog", 1000, { setup: setup && !!call, call, effect: !!dialog, note: "owned dialog seen: " + !!dialog + "; " + (call?.text ?? "") });
		await closeExtras();
	},
	async element_press_modal() {
		let setup = await closeExtras();
		let dlg;
		if (setup) {
			dlg = await fixtureExcelDialog(/^Find and Replace$/, "ReplaceDialog");
			setup = !!dlg;
		}
		let btn, discovery;
		if (setup) {
			for (const title of ["Find what:", "Replace with:"]) {
				const f = (await obFind(dlg.id, { role: "textfield", title, limit: 1 }))[0];
				if (f) await ob.call("element_set_value", { ref: f.ref, value: "-" });
			}
			const query = { role: "button", title: "Replace All", limit: 1 };
			setup = !!(await obFind(dlg.id, query))[0];
			if (setup) {
				discovery = await ut.call("ax_find", { target: dlg.id, ...query });
				btn = parse(discovery)?.[0];
			}
		}
		if (!setup) {
			record("element_press_modal", 3000, { setup: false, note: "could not open Find and Replace" });
			return closeExtras();
		}
		if (!btn?.ref) {
			record("element_press_modal", 3000, { call: discovery, effect: false, note: "server did not discover Replace All" });
			return closeExtras();
		}
		const expected = await excel.expectDialog(/^Microsoft Excel$/, dlg.id);
		if (!expected) throw new Error(excel.reason());
		const call = await ut.call("element_press", { ref: btn.ref }, 75_000);
		const box = await excel.waitDialog(expected, 3000);
		record("element_press_modal", 3000, { call, effect: !!box, note: "message box seen: " + !!box + "; " + call.text });
		if (call.timedOut) await restartUt();
		await closeExtras();
	},
	async set_value_format_type() {
		let setup = await closeExtras();
		let fc;
		let box, discovery;
		if (setup) {
			fc = await fixtureExcelDialog(/^Format Cells$/, "FormatCellsNumberDialog", "-Cell", "A1");
			const tab = fc && (await obFind(fc.id, { title: "Number", exact: true, limit: 1 }))[0];
			if (tab) await ob.call("element_press", { ref: tab.ref });
			await sleep(250);
			const custom = fc && (await obFind(fc.id, { title: "Custom", exact: true, limit: 1 }))[0];
			if (custom) await ob.call("element_click", { ref: custom.ref });
			await sleep(250);
			const query = { role: "textfield", title: "Type:", limit: 1 };
			setup = !!fc && !!(await obFind(fc.id, query))[0];
			if (setup) {
				discovery = await ut.call("ax_find", { target: fc.id, ...query });
				box = parse(discovery)?.[0];
			}
		}
		const call = box?.ref ? await ut.call("element_set_value", { ref: box.ref, value: "dd-mmm-yyyy" }) : discovery;
		const now = setup ? (await obFind(fc.id, { role: "textfield", title: "Type:", limit: 1 }))[0]?.value : undefined;
		record("set_value_format_type", 2000, { setup, call, effect: now === "dd-mmm-yyyy", note: "field reads " + JSON.stringify(now) + "; " + (call?.text ?? "Format Cells Type: not reached") });
		await closeExtras();
	},
	async set_value_dv_source(i) {
		let setup = await closeExtras();
		let dv;
		let src, discovery;
		if (setup) {
			dv = await fixtureExcelDialog(/^Data Validation$/, "DataValidation", "-Cell", "A12");
			const query = { role: "textfield", title: "Source:", limit: 1 };
			setup = !!dv && !!(await obFind(dv.id, query))[0];
			if (setup) {
				discovery = await ut.call("ax_find", { target: dv.id, ...query });
				src = parse(discovery)?.[0];
			}
		}
		const value = "p" + i + ",q" + i;
		const call = src?.ref ? await ut.call("element_set_value", { ref: src.ref, value }) : discovery;
		const now = setup ? (await obFind(dv.id, { role: "textfield", title: "Source:", limit: 1 }))[0]?.value : undefined;
		record("set_value_dv_source", 2000, { setup, call, effect: now === value, note: "field reads " + JSON.stringify(now) + "; " + (call?.text ?? "Source: not reached") });
		await closeExtras();
	},
	async click_window_frame(i) {
		const name = "C" + (5 + i);
		const target = (await closeExtras()) && (await cell(name));
		await ut.call("reset_session", {});
		const win = (await windows()).find(w => w.id === xl.id);
		const call = target ? await ut.call("click", { target: xl.id, x: target.x + target.width / 2 - win.x, y: target.y + target.height / 2 - win.y, frame: "window" }) : undefined;
		await sleep(200);
		record("click_window_frame", 1000, { setup: !!target, call, effect: (await cell(name))?.focused === true });
	},
	async element_click_covered(i) {
		const name = "D" + (7 + i);
		const target = (await closeExtras()) && (await cell(name));
		const discovery = target && await ut.call("ax_find", { target: xl.id, title: name, limit: 5 });
		const ref = discovery && (parse(discovery) ?? []).find(n => n.title === name)?.ref;
		if (target && !ref) return record("element_click_covered", 1000, { call: discovery, effect: false, note: "server did not discover the cell" });
		let cover, coverWin;
		if (ref) {
			const title = "cc-cover-" + process.pid + "-" + i;
			const left = Math.round(target.x + target.width / 2 - 60);
			const top = Math.round(target.y + target.height / 2 - 30);
			cover = spawn("powershell.exe", ["-NoProfile", "-Command",
				"Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.Form; $f.Text = '" + title + "'; $f.StartPosition = 'Manual'; $f.Location = New-Object System.Drawing.Point(" + left + "," + top + "); $f.Size = New-Object System.Drawing.Size(120,60); $f.TopMost = $true; $f.FormBorderStyle = 'None'; $f.Add_Shown({ $f.TopMost = $false; $f.TopMost = $true }); [void]$f.ShowDialog()"], { stdio: "ignore", windowsHide: false });
			if (cover.pid) ownedPids.add(cover.pid);
			const end = Date.now() + 5000;
			while (Date.now() < end && !(coverWin = (await windows()).find(w => w.title === title))) await sleep(100);
			// Shown re-applies TopMost: set before the form is shown, it is lost when Excel holds the foreground (round 6, J).
			while (coverWin && Date.now() < end && !isTopmost(coverWin.id)) await sleep(100);
		}
		const call = ref ? await ut.call("element_click", { ref }) : undefined;
		await sleep(200);
		// The check is only meaningful when the scratch window really covers the cell's centre.
		const hit = cover && parse(await ob.call("ax_element_at", { x: target.x + target.width / 2, y: target.y + target.height / 2 }));
		const covered = !!hit && hit.title !== name;
		record("element_click_covered", 1000, { setup: !!ref && covered, call, effect: (await cell(name))?.focused === true, note: covered ? undefined : "cover did not cover the cell: " + JSON.stringify(hit?.title) + "; cell " + JSON.stringify(target && [target.x, target.y, target.width, target.height]) + " cover " + JSON.stringify(coverWin && [coverWin.x, coverWin.y, coverWin.width, coverWin.height]) + " windows " + JSON.stringify((await windows()).map(w => w.title.slice(0, 30))) + " excel topmost " + isTopmost(xl.id) + " cover topmost " + (coverWin ? isTopmost(coverWin.id) : "-") });
		if (cover) try { execFileSync("taskkill", ["/T", "/F", "/PID", String(cover.pid)], { stdio: "ignore" }); } catch {}
	},
	async ax_find_within(i) {
		// A scratch form: 200 buttons plus a 6-checkbox group; the timed search reads only the group.
		if (!panel) {
			const title = "cc-within-" + process.pid;
			panel = spawn("powershell.exe", ["-NoProfile", "-STA", "-Command",
				"Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.Form; $f.Text = '" + title + "'; $f.Width = 900; $f.Height = 700; " +
				"for ($i = 0; $i -lt 200; $i++) { $b = New-Object System.Windows.Forms.Button; $b.Text = 'Item ' + $i; $b.Left = ($i % 10) * 55; $b.Top = [math]::Floor($i / 10) * 22; $b.Width = 50; $b.Height = 20; $f.Controls.Add($b) }; " +
				"$g = New-Object System.Windows.Forms.GroupBox; $g.Text = 'cc-score-panel'; $g.AccessibleName = 'cc-score-panel'; $g.Left = 580; $g.Top = 10; $g.Width = 280; $g.Height = 300; " +
				"for ($i = 0; $i -lt 6; $i++) { $c = New-Object System.Windows.Forms.CheckBox; $c.Text = 'Pick ' + $i; $c.Left = 10; $c.Top = 20 + $i * 25; $g.Controls.Add($c) }; " +
				"$f.Controls.Add($g); [void]$f.ShowDialog()"], { stdio: "ignore" });
			if (panel.pid) ownedPids.add(panel.pid);
			panelWin = parse(await ob.call("list_windows", { title, wait: 10000 }))?.[0];
		}
		const groupQuery = { title: "cc-score-panel", exact: true };
		if (!panelWin || !(await obFind(panelWin.id, groupQuery))[0]) return record("ax_find_within", 500, { setup: false, note: "observer could not find the scratch panel" });
		const discovery = await ut.call("ax_find", { target: panelWin.id, ...groupQuery });
		const group = parse(discovery)?.[0];
		if (!group?.ref) return record("ax_find_within", 500, { call: discovery, effect: false, note: "server did not discover the scratch panel" });
		const want = "Pick " + (i % 6);
		const call = await ut.call("ax_find", { target: panelWin.id, within: group.ref, title: want, exact: true });
		const got = (parse(call) ?? [])[0];
		const truth = (parse(await ob.call("ax_find", { target: panelWin.id, title: want, exact: true })) ?? [])[0];
		record("ax_find_within", 500, { call, effect: !!got && !!truth && got.title === want && got.x === truth.x && got.y === truth.y, note: "found " + JSON.stringify(got?.title) + " at " + JSON.stringify(got && [got.x, got.y]) + "; observer " + JSON.stringify(truth && [truth.x, truth.y]) });
	},
	async drag_background(i) {
		await dragRun("drag_background", DRAG_COLS[i], false);
	},
	async drag_takeover(i) {
		await dragRun("drag_takeover", DRAG_COLS[5 + i], true);
	},
	async aliases() {
		const raise = await ut.call("raise_window", { target: xl.id });
		const raised = (await windows()).some(w => w.id === xl.id && w.focused);
		const prefixed = await ut.call("ax_find", { target: "window:" + xl.id, value: "Bold", limit: 1 });
		const call = { ms: raise.ms + prefixed.ms, isError: raise.isError || prefixed.isError, text: raise.text + " | " + prefixed.text };
		record("aliases", 5000, { call, effect: raised && parse(prefixed)?.[0]?.value === (await cell("H3"))?.value && parse(prefixed)?.[0]?.value === "Bold" });
	},
	async uia_stall() {
		let setup = await closeExtras();
		const truth = setup && await cell("H3");
		if (setup && truth?.value !== "Bold") return record("uia_stall", 40_000, { setup: false, note: "observer could not read seeded H3 before the stall" });
		let dlg;
		let why = setup ? "" : "could not close earlier dialogs";
		if (setup) {
			const expected = await excel.expectDialog(/^New Formatting Rule$/);
			if (!expected) throw new Error(excel.reason());
			// The Home tab shows the Styles group; the ribbon may be on another tab or collapsed.
			const home = (await obFind(xl.id, { title: "Home", role: "tab", exact: true, limit: 1 }))[0];
			if (home) await ob.call("element_press", { ref: home.ref });
			await sleep(400);
			const cf = (await obFind(xl.id, { title: "Conditional Formatting", role: "menuitem", limit: 1 }))[0];
			if (cf) await ob.call("element_press", { ref: cf.ref });
			await sleep(400);
			const nr = cf && (await obFind(xl.id, { title: "New Rule...", exact: true, limit: 1 }))[0];
			if (nr) await ob.call("element_press", { ref: nr.ref });
			dlg = await excel.waitDialog(expected, 4000);
			setup = !!dlg;
			if (!setup) why = !cf ? `no Conditional Formatting menu item (Home tab ${home ? "pressed" : "not found"})` : !nr ? "no New Rule... item" : "no dialog after New Rule...";
		}
		if (!setup) {
			record("uia_stall", 40_000, { setup: false, note: "could not open New Formatting Rule: " + why });
			return closeExtras();
		}
		const stalled = ut.call("ax_tree", { target: dlg.id }, 40_000);
		await sleep(1000);
		const during = await ut.call("list_windows", {}, 1000);
		// Close the owned dialog after the one-second probe, so the blocked read has a chance to unwind.
		await closeExtras();
		const tree = await stalled;
		const t0 = Date.now();
		let after;
		while (Date.now() - t0 < 30_000) {
			if (after) measured.scriptedRetries++;
			after = await ut.call("ax_find", { target: xl.id, value: "Bold", limit: 1 }, 60_000);
			if (!after.isError) break;
			if (after.timedOut) await restartUt();
		}
		const recoverMs = Date.now() - t0;
		const blocked = during.ms > 1000 || !parse(during)?.some(w => w.id === xl.id);
		const recovered = !!after && !after.isError && matchesObservedCell(parse(after), truth);
		const call = { ms: tree.ms + recoverMs, isError: blocked || !!after?.isError, timedOut: tree.timedOut || during.timedOut, text: "ax_tree " + tree.ms + " ms; list_windows during " + during.ms + " ms; recovery probe " + recoverMs + " ms" };
		record("uia_stall", 40_000, { call, effect: !blocked && recovered, note: !recovered ? "recovery probe did not return the seeded Bold cell" : call.text });
		results.uia_stall.detail ??= [];
		results.uia_stall.detail.push({ axTreeMs: tree.ms, listWindowsDuringMs: during.ms, recoverMs, matchedObserverCell: recovered });
		if (tree.timedOut || during.timedOut) await restartUt();
	},
};

async function dragRun(name, col, takeover) {
	const from = (await closeExtras()) && (await cell(col + "1"));
	const to = from && (await cell(col + "4"));
	let call;
	if (to) {
		// Pointer input needs a screenshot frame of this target (both versions); the image goes nowhere.
		const shot = await ut.call("screenshot", { target: xl.id });
		const frame = /input coordinate frame (\d+)x(\d+)/.exec(shot.text);
		const win = (await windows()).find(w => w.id === xl.id);
		if (!frame && win) return record(name, 2000, { call: shot, effect: false, note: "server screenshot did not establish input coordinates" });
		if (frame) {
			const sx = Number(frame[1]) / win.width;
			const sy = Number(frame[2]) / win.height;
			const pt = (gx, gy) => ({ x: (gx - win.x) * sx, y: (gy - win.y) * sy });
			const path = [pt(from.x + from.width - 2, from.y + from.height - 2), pt(to.x + to.width / 2, to.y + to.height - 3)];
			await select(col + "1");
			call = await ut.call("drag", { target: xl.id, path, takeover });
		}
	}
	await sleep(400);
	const filled = to ? (await cell(col + "4"))?.value : undefined;
	const effect = filled === "Apr";
	// A background drag Excel ignores is still honest when the reply says to rerun it in takeover.
	const honestMiss = !takeover && !effect && call && !call.isError && /takeover: true/.test(call.text);
	record(name, 2000, { setup: !!call, call, effect, expectedRefusal: honestMiss, note: col + "4 reads " + JSON.stringify(filled) + "; " + (call?.text ?? "") });
}

// ---------- score ----------
const pct = (list, p) => {
	const s = [...list].sort((a, b) => a - b);
	return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : undefined;
};
function score() {
	const per = {};
	for (const [name, r] of Object.entries(results)) {
		const valid = r.runs.filter(x => !x.invalid);
		const times = valid.filter(x => !x.timedOut && x.ms !== undefined).map(x => x.ms);
		const p95 = pct(times, 95);
		const successTimes = valid.filter(x => x.ok && !x.expectedRefusal && x.ms !== undefined).map(x => x.ms);
		const successP95 = pct(successTimes, 95);
		per[name] = {
			n: valid.length,
			invalid: r.runs.length - valid.length,
			postActionFailures: valid.filter(x => x.postActionFailure).length,
			ok: valid.filter(x => x.ok).length,
			expectedRefusals: valid.filter(x => x.expectedRefusal).length,
			falseFailures: valid.filter(x => x.falseFailure).length,
			falseSuccesses: valid.filter(x => x.falseSuccess).length,
			timeouts: valid.filter(x => x.timedOut).length,
			p50: pct(times, 50),
			p95,
			localSpeed: successP95 === undefined ? null : Math.min(1, r.budgetMs / Math.max(1, successP95)),
			successP95: successP95 ?? null,
			verifiedLatencySamples: successTimes.length,
			budgetMs: r.budgetMs,
			correctness: valid.length ? valid.filter(x => x.ok).length / valid.length : 0,
			reliability: valid.length ? 1 - valid.filter(x => x.timedOut).length / valid.length : 0,
			speed: p95 === undefined ? 0 : Math.min(1, r.budgetMs / Math.max(1, p95)),
			notes: scorecardNotes(valid),
			invalidNotes: [...new Set(r.runs.filter(x => x.invalid && x.note).map(x => x.note))].slice(0, 3),
			...(r.detail ? { detail: r.detail } : {}),
		};
	}
	const scored = Object.entries(per).filter(([name, a]) => a.n > 0 && !UNSCORED[name]);
	const scores = scoreMetrics(scored);
	const measuredActions = Object.entries(per).filter(([name]) => !UNSCORED[name]).map(([, action]) => action);
	const planned = ORDER.filter(([name]) => want(name) && !UNSCORED[name]).reduce((sum, [, n]) => sum + n, 0)
		+ (want("type_text_tab") ? RUNS : 0); // includes the dependent value-search attempt
	return {
		score: scores.portable.score,
		rawScore: scores.portable.raw,
		scores,
		coverage: { planned, scored: measuredActions.reduce((sum, action) => sum + action.n, 0),
			setupSkips: measuredActions.reduce((sum, action) => sum + action.invalid, 0),
			notRun: planned - measuredActions.reduce((sum, action) => sum + action.n + action.invalid, 0),
			postActionFailures: measuredActions.reduce((sum, action) => sum + action.postActionFailures, 0) },
		parts: scores.legacy.parts,
		per,
		unscored: Object.keys(per).filter(k => per[k].n === 0),
		reportOnly: Object.fromEntries(Object.keys(per).filter(k => UNSCORED[k]).map(k => [k, UNSCORED[k]])),
	};
}

// ---------- run ----------
// --rescore <file>: recompute the score of a saved result with the current rules, then exit.
if (opt("rescore")) {
	const saved = JSON.parse(readFileSync(opt("rescore"), "utf8"));
	const scored = Object.entries(saved.per).filter(([name, a]) => a.n > 0 && (name === "gpu_blank" ? saved.gpuProxyQualified === true
		: ["appcontainer", "browser_crowded_close"].includes(name) ? !saved.reportOnly?.[name] : !UNSCORED[name])).map(([, a]) => a);
	const mean = k => scored.reduce((s, a) => s + a[k], 0) / Math.max(1, scored.length);
	const total = 60 * mean("correctness") + 25 * mean("reliability") + 15 * mean("speed");
	console.log(JSON.stringify({ file: opt("rescore"), metric: "legacy 60/25/15 composite", saved: saved.scores?.legacy?.score ?? saved.score, rescored: Math.round(total * 10) / 10,
		coverage: saved.coverage ?? { scored: scored.reduce((sum, a) => sum + a.n, 0), planned: null } }));
	process.exit(0);
}

const BASE_ORDER = [
	["list_windows", RUNS], ["capabilities", RUNS], ["ax_find_substring", RUNS], ["ax_find_exact", RUNS], ["ax_find_empty", RUNS],
	["type_text_tab", RUNS], ["press_keys_dialog", RUNS], ["set_value_format_type", RUNS],
	["set_value_dv_source", RUNS], ["click_window_frame", RUNS], ["element_click_covered", RUNS], ["drag_background", Math.min(RUNS, 5)],
	["drag_takeover", Math.min(RUNS, 5)], ["aliases", RUNS], ["ax_find_within", RUNS], ["uia_stall", STALL_RUNS],
	["type_text_tab_stress", STRESS_TAB], ["element_press_modal", RUNS],
];
// The WebView2 value regression is opt-in so it does not change the standard score.
const V2_ORDER = Object.keys(V2_BUDGETS).filter(name => name !== "webview2_set_value" || ONLY?.has(name)).map(name => [name,
	name === "escape_gate" ? Number(ESCAPE) : ["multi_monitor_dpi", "ax_frames", "clipboard", "browser_crowded_close", "appcontainer"].includes(name) ? 1 : RUNS]);
const ORDER = [...BASE_ORDER, ...V2_ORDER];
const ISSUES = { ax_find_substring: [8], ax_find_exact: [8], type_text_tab: [6], press_keys_dialog: [2],
	element_press_modal: [4], set_value_format_type: [5], set_value_dv_source: [5], click_window_frame: [11],
	drag_background: [7], aliases: [10], uia_stall: [3], delta: [23], browser_crowded_close: [20], chromium_background_press: [39],
	webview2_element_click: [46], webview2_overlap_click: [46], webview2_descendant_click: [46], webview2_set_value: [60, 63] };
const addDetail = (name, value) => (rec(name, V2_BUDGETS[name]).detail ??= []).push(value);
const started = new Date().toISOString();
const harnessHash = createHash("sha256");
harnessHash.update(readFileSync(new URL("./owned-window-foreground.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n")).update("\0");
for (const file of ["scorecard.mjs", "scorecard-v2.mjs", "scorecard-checks.mjs", "scorecard-metrics.mjs", "scorecard-machine.mjs", "scorecard-form.ps1", "scorecard-clipboard.ps1", "scorecard-webview2.ps1", "ax-frame-ocr.mjs", "scorecard-excel.mjs", "scorecard-excel.ps1", "scorecard-processes.mjs", "scorecard-processes.ps1"])
	harnessHash.update(readFileSync(path.join(here, "test", file), "utf8").replace(/\r\n/g, "\n")).update("\0");
if (ownedWindowCapture) harnessHash.update(readFileSync(new URL("./owned-window-capture.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n")).update("\0");
const harnessSha256 = harnessHash.digest("hex");
const activity = {};
const desktop = { mode: desktopMode, disruptions: [], ...(ownedWindowCapture ? { ownedWindowCapture } : {}),
	...(foregroundHandoff ? { foregroundHandoff } : {}) };
const census = async (args = []) => {
	const value = await excelCommand("Inventory", args);
	if (value.status !== "inventory" || !Array.isArray(value.processes)) throw new Error(value.reason ?? "Process inventory unavailable");
	return value.processes;
};
const processKey = process => `${process.pid}:${process.started}`;
const counts = processes => Object.fromEntries(["excel", "chromium"].map(kind => [kind, processes.filter(p => p.kind === kind).length]));
const processKind = name => /^excel$/i.test(name) ? "excel" : /^(chrome|chromium|msedge|brave)$/i.test(name) ? "chromium" : "helper";
const describeHolder = holder => holder ? { id: holder.id, pid: holder.pid, title: holder.title, app: holder.app } : null;
let failure, v2, machine, beforeProcesses, leakCheck, excelBirth, desktopWindow, processInventory;
console.log(`Desktop scenario declared: ${desktopMode}`);
try {
	beforeProcesses = await census();
	console.log(`Scorecard processes before: ${JSON.stringify(counts(beforeProcesses))}`);
	processInventory = await startProcessInventory();
	ob = startServer(here);
	if (!(await ob.init()).result) throw new Error("observer did not initialize");
	const initialized = await restartUt();
	machine = machineMetadata({ excel: EXCEL, displays: parse(await ob.call("list_displays", {})), serverRoot, harnessSha256 });
	v2 = scorecardV2({ ob, call: (...args) => ut.call(...args), parse, windows, wait, sleep, dir, record, detail: addDetail,
		foregroundHandoff, isolatedClipboard: argv.includes("--isolated-clipboard") });
	if (desktopMode !== "diagnostic" || ownedWindowCapture) {
		desktop.inputAtStart = await excelCommand("Desktop", []);
		if (desktop.inputAtStart.name !== "Default") throw new Error("The input desktop is locked or unavailable");
	}
	const prepareDesktop = async contention => {
		const win = await v2.desktopProbe(contention);
		if (!win) throw new Error("Owned desktop control window did not appear");
		desktopWindow = win;
		const isActive = async () => (await windows()).find(w => w.id === win.id && w.focused);
		let active = await isActive();
		if (!active) {
			await ob.call("raise_window", { id: win.id });
			active = await wait(isActive, 2000);
		}
		desktop.initialHolder = describeHolder(active ?? (await windows()).find(w => w.focused));
		if (!active) desktop.disruptions.push({ phase: "control", holder: desktop.initialHolder });
	};
	if (desktopMode === "quiet") await prepareDesktop(false);
	const useExcel = BASE_ORDER.some(([name, n]) => want(name) && n > 0 && name !== "ax_find_within");
	if (initialized.result && useExcel) {
		excelCreated = { status: "left-open", reason: "Excel startup identity could not be verified" };
		const created = await excelCommand("Create", ["-Workbook", wbPath, "-ExcelPath", EXCEL]);
		excelCreated = created;
		if (created.status !== "created") throw new Error(created.reason);
		excelBirth = created;
		ownedPids.add(created.pid);
		excelCreated = { status: "left-open", reason: "The scorecard workbook HWND could not be verified" };
		xl = await wait(async () => (await windows()).find(w => w.pid === created.pid && w.title === `${wbName} - Excel`), 10_000);
		if (!xl) throw new Error(excelCreated.reason);
		const identity = ["-Workbook", wbPath, "-ExcelPid", String(created.pid), "-Started", created.started, "-Hwnd", xl.id, "-Title", xl.title];
		const command = async (mode, ...args) => {
			const result = await excelCommand(mode, [...identity, ...args]);
			if (result.status === "left-open" && mode !== "CloseWorkbook") throw new Error(result.reason);
			return result;
		};
		const verified = await command("InspectBook");
		if (verified.proxy) identity.push("-Proxy", verified.proxy);
		excelFixtureCommand = command;
		excel = excelOwnership({ id: xl.id, title: xl.title,
			inspect: checkBook => command(checkBook ? "InspectBook" : "Inspect"),
			closeDialog: (id, dialogs, directOnly) => command("CloseDialog", "-Dialog", id, "-Dialogs", Buffer.from(JSON.stringify(dialogs)).toString("base64"),
				...(directOnly ? ["-DirectDialogOnly"] : [])),
			closeWorkbook: () => command("CloseWorkbook"), wait, sleep });
		await sleep(1500);
	}
	if (desktopMode === "contention") await prepareDesktop(true);
	const foreground = async () => (await windows().catch(() => [])).find(w => w.focused);
	const sample = (name, attempt, phase, holder) => {
		if (desktopMode === "diagnostic") return;
		const controlled = desktopMode === "contention" ? holder?.id === desktopWindow?.id
			: holder && (ownedPids.has(holder.pid) || v2.ownedPids.has(holder.pid));
		if (!controlled || desktopMode === "contention") desktop.disruptions.push({ action: name, attempt, phase, controlled: !!controlled, holder: describeHolder(holder) });
	};
	for (const [name, n] of ORDER) {
		if (!want(name) || n === 0) continue;
		for (let i = 0; i < n; i++) {
			const first = results[name]?.runs.length ?? 0;
			const before = await foreground();
			sample(name, i + 1, "before", before);
			measured = startActivity();
			try {
				if (initialized.result && excel && name in actions && !["ax_find_within", "capabilities"].includes(name) && !await excel.ensure()) {
					record(name, V2_BUDGETS[name] ?? 0, { setup: false, note: "Excel ownership check stopped the action: " + excel.reason() });
				} else if (initialized.result) await (actions[name] ?? v2.actions[name])(i);
				else record(name, V2_BUDGETS[name] ?? 0, { call: { isError: true, timedOut: initialized.timedOut }, effect: false,
					note: "server under test did not initialize: " + (initialized.error?.message ?? "no initialize result") });
			} catch (error) {
				if (error instanceof LiveInputStopped || error instanceof OwnedForegroundError) throw error;
				const runs = rec(name, V2_BUDGETS[name] ?? 0).runs;
				const note = "observer or harness error: " + String(error?.message ?? error).slice(0, 180);
				runs[first] = failureAfterObservation({ note, calls: measured.calls, prior: runs[first] });
			} finally {
				const after = await foreground();
				sample(name, i + 1, "after", after);
				(activity[name] ??= []).push(recordActivity(measured, results[name]?.runs[first], before && after ? before.id !== after.id : null));
				measured = undefined;
			}
		}
		const r = results[name] ?? { runs: [] };
		console.log(name.padEnd(24) + r.runs.map(x => (x.invalid ? "-" : x.ok ? "+" : "x")).join(""));
	}
} catch (error) {
	failure = String(error?.stack ?? error);
} finally {
	if (desktopMode !== "diagnostic" || ownedWindowCapture) {
		desktop.inputAtEnd = await excelCommand("Desktop", []).catch(error => ({ error: error.message }));
	}
	v2?.cleanup();
	if (panel) try { execFileSync("taskkill", ["/T", "/F", "/PID", String(panel.pid)], { stdio: "ignore" }); } catch {}
	ob?.kill();
	ut?.kill();
	excelCleanup = excel ? await excel.cleanup() : excelCreated;
	try {
		const args = excelBirth ? ["-ExcelPid", String(excelBirth.pid), "-Started", excelBirth.started] : [];
		const baseline = new Set((beforeProcesses ?? []).map(processKey));
		let after, residual, job;
		const observeExit = async () => {
			after = await census(args);
			job = await processInventory?.snapshot();
			const known = new Map(after.map(candidate => [candidate.pid, candidate]));
			for (const child of job?.live ?? []) {
				if (!known.has(child.pid)) known.set(child.pid, { ...child, kind: processKind(child.name) });
			}
			after = [...known.values()];
			residual = after.filter(candidate => !baseline.has(processKey(candidate)));
			return residual.length === 0 && job?.active === 1 && job.total === job.admissions.length;
		};
		const exitWaitStarted = performance.now();
		const exited = await wait(observeExit, 3500);
		if (!exited && job?.live.some(child => /^splwow64$/i.test(child.name))) {
			const remaining = 8000 - (performance.now() - exitWaitStarted);
			if (remaining > 0) await wait(observeExit, remaining);
		}
		const observed = new Set(job?.admissions);
		const unobserved = [...new Set([...ownedPids, ...(v2?.ownedPids ?? [])])].filter(pid => !observed.has(pid));
		const complete = job?.rootPresent === true && job.total === job.admissions.length && unobserved.length === 0;
		const verifiedExited = complete && job.active === 1 && job.live.length === 0;
		leakCheck = { before: beforeProcesses ? counts(beforeProcesses) : null, after: counts(after), failureToClean: residual,
			noMatchingResidualsObserved: residual.length === 0, job: { ...job, unobserved, complete, verifiedExited } };
		console.log(`Scorecard processes after: ${JSON.stringify(leakCheck.after)}`);
		for (const entry of residual) console.error(`Failure to clean ${entry.kind} PID ${entry.pid}: ${JSON.stringify(entry.titles)}`);
		if (residual.length === 0) console.log("Process inventory: no matching residuals observed");
		if (!verifiedExited) throw new Error("The scorecard job inventory did not verify exit of every admitted child");
	} catch (error) {
		leakCheck = { before: beforeProcesses ? counts(beforeProcesses) : null, ...leakCheck, error: error.message };
		console.error(`Failure to verify process cleanup: ${error.message}`);
	}
	if (processInventory) {
		leakCheck.monitor = { ...processInventory.identity, exited: false };
		try {
			await processInventory.stop();
			leakCheck.monitor.exited = true;
		} catch (error) { leakCheck.error ??= error.message; }
	}
	desktop.qualified = desktopMode === "quiet" && desktop.inputAtStart?.name === "Default" &&
		desktop.inputAtEnd?.name === "Default" && desktop.disruptions.length === 0 &&
		leakCheck.after?.excel === 0 && leakCheck.after?.chromium === 0 && !leakCheck.error &&
		leakCheck.job?.verifiedExited === true && leakCheck.monitor?.exited === true;
	if (excelCleanup?.status === "left-open" || leakCheck.error || leakCheck.failureToClean?.length) {
		retainedTemp = dir;
		console.log(`${excelCleanup?.reason ?? "Process cleanup incomplete"}. Temporary files retained at ${dir}`);
	} else if (excelCleanup?.status === "scratch-closed" &&
		(excelCleanup.remainingWorkbooks !== 0 || excelCleanup.remainingProtectedViews !== 0)) {
		retainedTemp = dir;
		const reason = excelCleanup.remainingWorkbooks > 0 || excelCleanup.remainingProtectedViews > 0
			? "Other Excel workbooks remain open." : "Remaining Excel workbooks could not be counted.";
		console.log(`Excel scratch workbook closed. ${reason} Temporary files retained at ${dir}`);
	} else {
		await sleep(500);
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		} catch (error) {
			retainedTemp = dir;
			console.log(`Temporary files retained at ${dir} (${error.code ?? "removal failed"})`);
		}
	}
}
const reporting = Object.fromEntries(Object.entries(activity).map(([name, runs]) => [name, summarizeActivity(runs)]));
const overall = summarizeActivity(Object.entries(activity).filter(([name]) => !UNSCORED[name]).flatMap(([, runs]) => runs));
if (machine) machine.addonLoadedVersions = [...loadedAddons].sort();
const out = { label: LABEL, server: serverRoot, commit: buildCommit, harnessSha256, started, finished: new Date().toISOString(),
	runs: RUNS, stallRuns: STALL_RUNS, gpuProxyQualified: !UNSCORED.gpu_blank, issues: Object.fromEntries(Object.keys(results).map(name => [name, ISSUES[name]])),
	machine, reporting, overall, desktop, leakCheck, ...(excelCleanup ? { excelCleanup } : {}), ...(retainedTemp ? { retainedTemp } : {}),
	...(failure ? { failure } : {}), ...score() };
mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
console.log(`portable score ${out.score} (raw ${out.rawScore.toFixed(6)}); scored coverage ${out.coverage.scored}/${out.coverage.planned}, ${out.coverage.setupSkips} setup skips, ${out.coverage.postActionFailures} post-action failures`);
const local = out.scores.localSpeed;
console.log(`local speed ${local.score ?? "n/a"} (same-machine A/B only; raw ${local.raw?.toFixed(6) ?? "n/a"}; ${local.measuredActions}/${local.eligibleActions} actions with verified success latency)`);
console.log(`legacy 60/25/15 composite ${out.scores.legacy.score} (raw ${out.scores.legacy.raw.toFixed(6)})`);
console.log("ax_find_value_hit (#6): " + (out.per.ax_find_value_hit ? out.per.ax_find_value_hit.ok + "/" + out.per.ax_find_value_hit.n : "not run"));
console.log("written " + OUT);
console.log(`Quiet gate qualified: ${out.desktop.qualified}`);
const closeDelivery = out.per.browser_chrome?.detail?.map(attempt => attempt.closeDelivery).filter(Boolean);
if (closeDelivery?.length) console.log(`Browser Ctrl+W delivery: ${closeDelivery.join(", ")}`);
if (failure) {
	console.error(failure);
	process.exit(1);
}
if (leakCheck.error || leakCheck.failureToClean?.length || excelCleanup?.status === "left-open" ||
	(desktopMode === "quiet" && !desktop.qualified) ||
	(webview2WriteOnly && out.per.webview2_set_value?.ok !== RUNS)) process.exitCode = 1;
