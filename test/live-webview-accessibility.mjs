// Windows live check: run only in an approved desktop slot. All input targets are disposable.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startServer, textOf } from "./client.mjs";
import { waitForOwnedForeground } from "./owned-window-foreground.mjs";
import { startProcessInventory } from "./scorecard-processes.mjs";

assert.equal(process.platform, "win32");
const required = name => {
	assert.ok(process.env[name], `Set ${name} to the approved fixture input`);
	return realpathSync(process.env[name]);
};
const native = required("PAOTUI_NATIVE_FILE");
const baseline = required("PAOTUI_BASELINE_NATIVE_FILE");
const baselineServer = required("PAOTUI_BASELINE_SERVER_ROOT");
const sdk = path.join(required("NUGET_PACKAGES"), "microsoft.web.webview2", "1.0.4370.26");
assert.notEqual(native, baseline);
const workspace = fileURLToPath(new URL("../.native-build/", import.meta.url));
const dir = mkdtempSync(path.join(workspace, "ax-live-"));
const prefix = `paotui-${process.pid}-`;
const guarded = new URL("./owned-window-capture.mjs", import.meta.url).href;
const fixture = name => fileURLToPath(new URL(name, import.meta.url));
const clients = [], children = new Set();
const fixturePids = new Set();
const log = path.join(dir, "app.log");
const entries = () => existsSync(log) ? readFileSync(log, "utf8").trim().split(/\r?\n/) : [];
const ps = ["-NoProfile", "-NonInteractive", "-STA"];

async function wait(label, probe, ms = 5500) {
	const deadline = performance.now() + ms;
	do {
		const result = await probe();
		if (result) return result;
		await sleep(100);
	} while (performance.now() < deadline);
	throw new Error(`Timed out waiting for ${label}`);
}
function server(addon, root, takeover) {
	const client = startServer({ PAOTUI_NATIVE_FILE: addon, PAOTUI_DATA_DIR: path.join(dir, "data"),
		PAOTUI_FIXTURE_WINDOW_PREFIX: prefix,
		NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${guarded}`].filter(Boolean).join(" "),
		PAOTUI_TAKEOVER: takeover, COMPUTER_TAKEOVER: undefined }, root);
	clients.push(client);
	return client;
}
function form(script, name, ...args) {
	const title = prefix + name;
	const child = spawn("powershell.exe", [...ps, "-File", fixture(script), "-Title", title, ...args], {
		windowsHide: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, TEMP: dir, TMP: dir },
	});
	assert.ok(child.pid, "Fixture process did not start");
	children.add(child);
	fixturePids.add(child.pid);
	child.stderr.on("data", bytes => process.stderr.write(bytes));
	return { child, title };
}
function stop(app) {
	const { child } = app;
	if (child.exitCode === null && child.signalCode === null)
		execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
	children.delete(child);
}
const inventory = await startProcessInventory();
const main = server(native);
const refuse = server(native, undefined, "refuse");
const before = server(baseline, baselineServer);
async function call(name, args = {}, client = main) {
	const result = await client.call(name, args);
	const reply = { text: textOf(result), error: !!(result.isError || result.error) };
	if (/UserStopped:/.test(reply.text)) throw new Error(reply.text);
	return reply;
}
function ok(reply, label) {
	assert.equal(reply.error, false, `${label}: ${reply.text}`);
	return reply.text;
}
const json = async (name, args, client) => JSON.parse(ok(await call(name, args, client), name));
const windows = () => json("list_windows", { limit: 48 });
const same = (a, b) => a?.id === b?.id && a?.pid === b?.pid && a?.title === b?.title;
const findWindow = (list, app, title = app.title) => list.find(w => w.pid === app.child.pid && w.title === title);
async function identify(app, title) {
	return wait(title ?? app.title, async () => {
		assert.equal(app.child.exitCode, null, `Fixture ${app.title} exited`);
		return findWindow(await windows(), app, title);
	}, 12_000);
}
async function owned(w, foreground = false) {
	const found = (await windows()).find(item => same(item, w));
	assert.ok(found, `Owned window changed: ${w.title}`);
	assert.ok(!foreground || found.focused, `Owned window does not hold foreground: ${w.title}`);
	return found;
}
async function rootOwner(w) {
	assert.match(String(w.id), /^\d+$/);
	return execFileSync("powershell.exe", [...ps, "-Command", `
Add-Type -Name Owner -Namespace Scorecard -MemberDefinition @'
[DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint relation);
public static long RootOwner(long id) {
    IntPtr window = new IntPtr(id);
    IntPtr owner;
    while ((owner = GetWindow(window, 4)) != IntPtr.Zero) window = owner;
    return window.ToInt64();
}
'@
[Scorecard.Owner]::RootOwner(${w.id})
`], { encoding: "utf8", windowsHide: true }).trim();
}
const find = (w, args, client) => json("ax_find", { target: w.id, ...args }, client);
const lookup = async (w, title, client) => (await find(w, { title, exact: true, limit: 1 }, client))[0];
const node = (w, title, client) => wait(title, () => lookup(w, title, client));
async function refAction(w, title, name, args, { client = main, foreground = true } = {}) {
	const ref = (await node(w, title, client)).ref;
	await owned(w, foreground);
	return call(name, { ref, ...args }, client);
}
const press = (w, title, options) => refAction(w, title, "element_press", {}, options);
const click = (w, title, options) => refAction(w, title, "element_click", {}, options);
async function hit(w, n) {
	const x = Math.floor(n.x + n.width / 2), y = Math.floor(n.y + n.height / 2);
	assert.ok(Number.isSafeInteger(x) && Number.isSafeInteger(y));
	await owned(w);
	const top = execFileSync("powershell.exe", [...ps, "-Command",
		"Add-Type -Name Hit -Namespace Scorecard -MemberDefinition '" +
		"[StructLayout(LayoutKind.Sequential)] public struct Point { public int x, y; } " +
		"[DllImport(\"user32.dll\")] private static extern IntPtr WindowFromPoint(Point p); " +
		"[DllImport(\"user32.dll\")] private static extern IntPtr GetAncestor(IntPtr h,uint flags); " +
		"[DllImport(\"user32.dll\")] private static extern bool SetProcessDPIAware(); " +
		"public static long RootAt(int x,int y) { SetProcessDPIAware(); return GetAncestor(WindowFromPoint(new Point { x=x,y=y }),2).ToInt64(); }'; " +
		`[Scorecard.Hit]::RootAt(${x},${y})`], { encoding: "utf8", windowsHide: true }).trim();
	assert.equal(top, w.id, "Pointer location must be over the inspected fixture window");
	return json("ax_element_at", { target: w.id, x, y });
}
async function coordinateClick(w, title, takeover) {
	const target = await node(w, title);
	assert.equal((await hit(w, target))?.title, title);
	const window = await owned(w, true);
	return call("click", { target: w.id, x: Math.floor(target.x + target.width / 2 - window.x),
		y: Math.floor(target.y + target.height / 2 - window.y), frame: "window", takeover });
}
const pointerWarning = reply => reply.text.match(/^.*(?:No checked pointer point|Pointer verification (?:failed|unavailable)).*$/gmi) ?? [];
const errorNoSend = (reply, label) => {
	assert.ok(reply.error && /^(?:BackgroundUnavailable|InputFailed):.*(?:no (?:action|input) was sent|nothing was (?:sent|done|invoked|clicked))/mi.test(reply.text), `${label}: ${reply.text}`);
};
const labels = async (w, title) => [...new Set((await find(w, { title, limit: 12 })).map(n => n.title))].sort();
const state = async (w, title, expected) => {
	await wait(expected.join(", "), async () => JSON.stringify(await labels(w, title)) === JSON.stringify(expected));
	await sleep(180);
	assert.deepEqual(await labels(w, title), expected, "Effects must not replay");
};
const focused = async (w, label) => {
	await owned(w, true);
	if (label) assert.equal((await node(w, label)).focused, true);
	const result = await json("ax_focused");
	if (!label) assert.equal(result, null);
	else if (result !== null) {
		assert.equal(result.title, label);
		assert.equal(result.focused, true);
	}
	await owned(w, true);
	if (label) assert.equal((await lookup(w, label))?.focused, true);
	return result?.title ?? null;
};

const page = path.join(dir, "fixture.html");
writeFileSync(page, `<!doctype html><meta charset="utf-8"><title>Owned accessibility fixture</title>
<style>
body { margin: 8px; font: 14px sans-serif } .row { display: flex; align-items: center; gap: 8px; margin-bottom: 4px }
.stack { display: inline-grid; position: relative } .stack button { width: 125px; height: 28px }
.overlay { position: absolute; inset: 0 } p { margin: 3px 0 } .scroller { height: 25px; width: 156px; overflow: auto }
</style>
<div role="group" aria-label="Fixture scope">
 <div class="row"><button onclick="count('action')">Action item</button><button onclick="count('cover')">OS covered target</button><span class="stack">
  <button onclick="count('underlay')">Underlay target</button><button class="overlay" onclick="count('overlay')">DOM overlay</button>
 </span></div>
 <div class="row"><label><input type="checkbox" onchange="count('checkbox')"> Exposed checkbox</label>
  <label><input type="checkbox" id="mixed"> Mixed checkbox</label>
  <label><input type="radio" name="choice" checked> First choice</label><label><input type="radio" name="choice" onchange="count('choice')"> Second choice</label></div>
 <div class="row"><input aria-label="Web edit" value="scratch" onfocus="webFocus(true)" onblur="webFocus(false)"><button onclick="chrome.webview.postMessage('save')">Open scratch Save As</button></div>
 <div class="row"><span id="action">Action count 0</span><span id="cover">Pointer count 0</span><span id="checkbox">Toggle count 0</span><span id="web-focus">Web focus absent</span></div>
 <div class="row"><span id="underlay">Overlay underlay count 0</span><span id="overlay">Overlay top count 0</span><span id="choice">Second choice count 0</span></div>
 <table role="grid" aria-label="Fixture table"><tr><th>Amount</th></tr><tr><td>42</td></tr></table>
 <div role="tablist" aria-label="Fixture tabs"><button role="tab" aria-selected="true">Fixture one</button><button role="tab" aria-selected="false">Fixture two</button></div>
 <div class="row"><button>Shared label</button><button>Shared label</button><span id="scroll-status">Not scrolled</span>
  <div class="scroller" onscroll="document.getElementById('scroll-status').textContent = 'Scroll observed'"><div style="height:90px"></div><button>Scroll item</button></div></div>
</div>
<script>
 document.getElementById('mixed').indeterminate = true;
 function count(id) { const el = document.getElementById(id); el.textContent = el.textContent.replace(/\\d+$/, n => Number(n) + 1); }
 function webFocus(active) { document.getElementById('web-focus').textContent = active ? 'Web focus observed' : 'Web focus absent'; }
</script>`);

async function traversal(w) {
	const query = { title: "Shared label", role: "button", exact: true, limit: 2 };
	const samples = [];
	for (const [build, client] of [["before", before], ["candidate", main]]) {
		await node(w, "Fixture scope", client);
		const tree = ok(await call("ax_tree", { target: w.id, maxNodes: 120 }, client), "small fixture tree");
		const refs = [...tree.matchAll(/\[ref=(e\d+)\]/g)].map(m => m[1]);
		const ms = [];
		let matches;
		for (let i = 0; i < 3; i++) {
			const start = performance.now();
			matches = await find(w, query, client);
			ms.push(Math.round(performance.now() - start));
		}
		const distinct = new Set(matches.map(n => n.ref)).size;
		assert.ok(refs.length > 0 && refs.length <= 120);
		if (client === main) {
			assert.equal(refs.length, new Set(refs).size, "Tree contains repeated refs");
			assert.equal(distinct, 2, "The limit must retain both equal-label controls");
			assert.notEqual(matches[0].x, matches[1].x);
		}
		samples.push({ build, reportedNodes: Number(/nodes=(\d+)/.exec(tree)?.[1]), emittedRefs: refs.length,
			uniqueRefs: new Set(refs).size, matches: matches.length, distinct, elapsedMs: ms });
	}
	const within = (await node(w, "Fixture scope")).ref;
	const scoped = await find(w, { ...query, within });
	assert.equal(new Set(scoped.map(n => n.ref)).size, 2);
	const tiny = ok(await call("ax_tree", { target: w.id, maxNodes: 5 }), "limited tree");
	const limitedNodes = Number(/nodes=(\d+) \(truncated:/.exec(tiny)?.[1]);
	assert.ok(limitedNodes > 0 && limitedNodes <= 5, tiny);
	assert.match(tiny, /truncated \(5 nodes\); some children not read/);
	console.log(JSON.stringify({ issue: 94, samples, scopedDistinct: scoped.length, limitedNodes }));
	for (const [role, canonical] of [["tab", "tab"], ["TabItem", "tab"], ["table", "table"], ["DataGrid", "table"], ["tabgroup", "tabgroup"]]) {
		for (const scope of [undefined, within]) {
			const found = await find(w, { role, within: scope, limit: 1 });
			assert.deepEqual(found.map(n => n.role), [canonical], `${role} role, ${scope ? "scoped" : "whole window"}`);
		}
	}
	console.log(JSON.stringify({ issue: 95, roleChecks: 10 }));
}

async function pointerAndState(w) {
	const box = await node(w, "Exposed checkbox");
	const mixed = await node(w, "Mixed checkbox");
	const a = await node(w, "First choice"), b = await node(w, "Second choice");
	assert.equal(box.checked, "false");
	assert.equal(mixed.checked, "mixed");
	assert.deepEqual([a.selected, b.selected], [true, false]);
	const button = await node(w, "Action item");
	assert.ok(!("checked" in button) && !("selected" in button));
	const checkboxHit = await hit(w, box);
	const exposed = await click(w, box.title);
	ok(exposed, "exposed checkbox delivery");
	const exposedWarnings = pointerWarning(exposed);
	await state(w, "Toggle count ", ["Toggle count 1"]);
	assert.equal((await node(w, box.title)).checked, "true");
	console.log(JSON.stringify({ probe: "exposed checkbox", hitRole: checkboxHit?.role, hitTitle: checkboxHit?.title,
		checked: "true", count: 1, warnings: exposedWarnings }));
	if (checkboxHit?.title === box.title) assert.deepEqual(exposedWarnings, []);
	else assert.ok(!exposedWarnings.length || (exposedWarnings.length === 1 && /Pointer verification unavailable/.test(exposedWarnings[0])), exposed.text);
	const radio = await click(w, b.title);
	ok(radio, "select second radio");
	console.log(JSON.stringify({ probe: "radio delivery", warnings: pointerWarning(radio) }));
	await state(w, "Second choice count ", ["Second choice count 1"]);
	const selected = await wait("second radio selection", async () => {
		const first = (await node(w, a.title)).selected;
		const second = (await node(w, b.title)).selected;
		return first === false && second === true && [first, second];
	});
	const beneath = await node(w, "Underlay target");
	const overlayHit = await hit(w, beneath);
	if (overlayHit?.role === "button") assert.equal(overlayHit.title, "DOM overlay");
	const overlay = await click(w, beneath.title);
	ok(overlay, "overlay diagnostic must stay advisory");
	assert.equal(pointerWarning(overlay).length, 1, overlay.text);
	await state(w, "Overlay ", ["Overlay top count 1", "Overlay underlay count 0"]);

	const target = await node(w, "OS covered target");
	const app = form("scorecard-form.ps1", "topmost-cover", "-MarkerColor", "#FDBC42", "-WatchClicks",
		"-Left", String(Math.floor(target.x - 8)), "-Top", String(Math.floor(target.y - 8)));
	try {
		const cover = await identify(app);
		await activate(cover, app);
		assert.ok(cover.x <= target.x && cover.y <= target.y && cover.x + cover.width >= target.x + target.width && cover.y + cover.height >= target.y + target.height);
		assert.equal((await hit(cover, target))?.title, "Cover clicks 0");
		const reply = await click(w, target.title, { foreground: false });
		assert.equal(pointerWarning(reply).length, 1, reply.text);
		if (reply.error) errorNoSend(reply, "covered pointer not sent");
		await state(cover, "Cover clicks ", [`Cover clicks ${reply.error ? 0 : 1}`]);
		await state(w, "Pointer count ", ["Pointer count 0"]);
		console.log(JSON.stringify({ issues: [90, 96], exposed: "false -> true, 1 click", exposedWarnings, overlay: pointerWarning(overlay),
			covered: pointerWarning(reply), coverClicks: reply.error ? 0 : 1, mixed: mixed.checked, unsupported: "absent", selected }));
	} finally { stop(app); }
}

const activate = (target, app) => waitForOwnedForeground(app.child, target, windows);

const coverArgs = w => ["-MarkerColor", "#2C66BD", "-WatchClicks",
	"-Left", String(Math.floor(w.x + 8)), "-Top", String(Math.floor(w.y + 8))];

async function activation(w, app) {
	await activate(w, app);
	ok(await press(w, "Action item"), "embedded host already foreground");
	await state(w, "Action count ", ["Action count 1"]);
	const scroll = await node(w, "Scroll item");
	const scrollReply = await refAction(w, scroll.title, "element_press", { action: "scrollintoview" });
	if (scroll.actions.includes("scrollintoview")) {
		ok(scrollReply, "published scrollintoview action");
		await node(w, "Scroll observed");
	} else assert.ok(scrollReply.error && /pattern|not support|unavailable/i.test(scrollReply.text), scrollReply.text);

	const ordinary = form("scorecard-form.ps1", "ordinary-cover", ...coverArgs(w));
	try {
		const cover = await identify(ordinary);
		await activate(cover, ordinary);
		assert.ok(cover.x < w.x + w.width && cover.x + cover.width > w.x && cover.y < w.y + w.height && cover.y + cover.height > w.y);
		const refused = await press(w, "Action item", { client: refuse, foreground: false });
		errorNoSend(refused, "explicit refusal");
		await owned(cover, true);
		await state(w, "Action count ", ["Action count 1"]);
		ok(await press(w, "Action item", { foreground: false }), "normal takeover from cover");
		await state(w, "Action count ", ["Action count 2"]);
		await owned(cover, true);
		console.log(JSON.stringify({ probe: "activation", foregroundCount: 1, coveredCount: 2, focusReturned: true,
			refusal: refused.text.split("\n")[0], scroll: scrollReply.text.split("\n")[0] }));
	} finally { stop(ordinary); }
}

async function deniedActivation(w) {
	// Use a server that did not send the cover's foreground-establishing click.
	const client = server(native);
	assert.ok((await client.init()).result, "Could not initialise the isolated activation client");
	assert.equal((await json("capabilities", {}, client)).takeoverSetting, "prefer");
	const probeLog = path.join(dir, "foreground-refusal.log");
	const locked = form("scorecard-form.ps1", "locked-cover", ...coverArgs(w), "-LockOnClick", "-ProbeLog", probeLog);
	try {
		const cover = await identify(locked);
		await activate(cover, locked);
		ok(await coordinateClick(cover, "Cover clicks 0", true), "give the owned cover the last pointer input");
		await state(cover, "Cover clicks ", ["Cover clicks 1"]);
		const lock = await wait("owned foreground-lock result", () => existsSync(probeLog) && readFileSync(probeLog, "utf8"));
		assert.equal(lock, "True", "Win32 refused to lock the foreground cover");
		await owned(cover, true);
		const denied = await press(w, "Action item", { client, foreground: false });
		errorNoSend(denied, "foreground activation denied");
		assert.ok(denied.text.includes(`Window ${w.id} (`), denied.text);
		await owned(cover, true);
		await state(w, "Action count ", ["Action count 2"]);
		console.log(JSON.stringify({ issue: 91, denied: denied.text.split("\n")[0], focusRetained: true, actions: 2 }));
	} finally { stop(locked); }
}

async function focusAndModal(w, app) {
	await activate(w, app);
	ok(await click(w, "Web edit"), "focus WebView edit");
	await node(w, "Web focus observed");
	const webFocus = await focused(w, "Web edit");
	// The global provider can lack a confirmed element even while the scoped edit reports focus.
	assert.ok(await lookup(w, "Web focus observed"), "The focus read must not blur the WebView edit");
	ok(await refAction(w, "Native edit", "element_focus"), "focus WPF edit");
	const nativeFocus = await focused(w, "Native edit");
	assert.equal(nativeFocus, "Native edit");
	ok(await press(w, "Clear keyboard focus"), "clear owned focus");
	await wait("Win32 reports no focus", () => entries().includes("no keyboard focus"));
	assert.equal(await focused(w), null);

	ok(await press(w, "Open independent modal"), "open owned modal");
	const modal = await identify(app, `${app.title} Modal`);
	assert.equal(await rootOwner(modal), w.id);
	await wait("owned modal edit has keyboard focus", () => entries().includes("modal keyboard focus"));
	const modalFocus = await focused(modal, "Modal edit");
	assert.equal(modalFocus, "Modal edit");
	const blocked = await press(w, "Action item", { foreground: false });
	errorNoSend(blocked, "independent modal boundary");
	await owned(modal, true);
	ok(await press(modal, "Close owned modal"), "close owned modal");
	await wait("owned modal closed", async () => !(await windows()).some(x => same(x, modal)));
	await state(w, "Action count ", ["Action count 2"]);
	console.log(JSON.stringify({ issues: [91, 93], actions: 2, modal: blocked.text.split("\n")[0],
		webFocus, webScopedFocus: true, nativeFocus, modalFocus, noFocus: null }));
}

async function savePaths(w, app) {
	await activate(w, app);
	for (const [trial, method] of [[1, "press"], [2, "pointer"], [3, "cancel"], [4, "invalid"]]) {
		const destination = path.join(dir, `saved-${trial}.txt`);
		ok(await click(w, "Open scratch Save As"), "open native picker from WebView");
		const dialog = await identify(app, `${app.title} Save As ${trial}`);
		assert.equal(await rootOwner(dialog), w.id);
		await activate(dialog, app);
		const filename = async () => (await find(dialog, { role: "textfield", title: "File name:", exact: true, limit: 1 }))[0];
		const input = await wait("editable picker filename", filename);
		const value = method === "invalid" ? "paotui-invalid|file.txt" : destination;
		await owned(dialog, true);
		ok(await call("element_set_value", { ref: input.ref, value }), "write scratch filename");
		await wait("picker filename readback", async () => (await filename())?.value === value);
		if (method === "pointer") {
			ok(await coordinateClick(dialog, "Save"), "coordinate activation of owned Save button");
		} else ok(await press(dialog, method === "cancel" ? "Cancel" : "Save"), `${method} native picker button`);
		if (method === "invalid") {
			const error = await wait("owned picker error", async () => (await windows()).find(x => x.pid === app.child.pid && x.id !== dialog.id && x.id !== w.id && x.focused));
			assert.equal(await rootOwner(error), w.id);
			const tree = ok(await call("ax_tree", { target: error.id, maxNodes: 32 }), "picker error read");
			assert.match(tree, /file name is not valid|invalid file name/i);
			assert.doesNotMatch(tree, /dispatching an input-synchronous call/i);
			assert.equal(existsSync(destination), false);
			ok(await press(error, "OK"), "dismiss owned filename error");
			ok(await press(dialog, "Cancel"), "cancel invalid destination");
		}
		await wait("picker closed", async () => !(await windows()).some(x => same(x, dialog)));
		const saved = trial < 3;
		await wait("exactly one picker result", () => entries().includes(`${saved ? "save" : "cancel"} ${trial}`));
		if (saved) assert.deepEqual(readFileSync(destination), Buffer.from(`Paotui owned WebView2 Save As ${trial}\n`));
		else assert.equal(existsSync(destination), false);
		console.log(JSON.stringify({ probe: "picker", trial, method, result: saved ? "byte-exact save" : "cancelled, no file" }));
	}
	const saveLog = entries().filter(line => /^(?:open|save|cancel|unexpected)/.test(line));
	assert.deepEqual(saveLog, ["open 1", "save 1", "open 2", "save 2", "open 3", "cancel 3", "open 4", "cancel 4"]);
	console.log(JSON.stringify({ issue: 92, saveLog, byteExact: [1, 2], invalidFilenameObserved: true }));
}

const failures = [];
try {
	for (const [client, policy] of [[main, "prefer"], [refuse, "refuse"], [before, "prefer"]]) {
		assert.ok((await client.init()).result, "MCP fixture server did not initialise");
		const capabilities = await json("capabilities", {}, client);
		assert.equal(capabilities.takeoverSetting, policy);
		assert.equal(capabilities.inputVerification.blocking, false);
		assert.doesNotMatch(String(JSON.stringify(capabilities.screenState)), /"(?:locked|screenLocked)":true/i);
	}
	const app = form("scorecard-webview2.ps1", "composition", "-Page", page, "-Profile", path.join(dir, "profile"),
		"-Sdk", sdk, "-Composition");
	const w = await identify(app);
	await node(w, "Fixture scope");
	await activate(w, app);
	await traversal(w);
	await pointerAndState(w);
	await activation(w, app);
	await savePaths(w, app);
	await focusAndModal(w, app);
	await deniedActivation(w);
} catch (error) {
	failures.push(error);
}
try {
	for (const client of clients) client.close({ force: true });
	for (const child of children) stop({ child });
	const cleaned = await wait("all owned worker and WebView processes exit", async () => {
		const job = await inventory.snapshot();
		return job.rootPresent && job.active === 1 && job.live.length === 0 &&
			job.total === job.admissions.length && [...fixturePids].every(pid => job.admissions.includes(pid)) && job;
	});
	console.log(JSON.stringify({ cleanup: "verified exit", spawned: cleaned.total - 1 }));
} catch (error) {
	failures.push(error);
}
try { await inventory.stop(); }
catch (error) { failures.push(error); }
try { rmSync(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 200 }); }
catch (error) { failures.push(error); }
if (failures.length === 1) throw failures[0];
if (failures.length > 1) throw new AggregateError(failures, "The owned journey reported multiple failures");
