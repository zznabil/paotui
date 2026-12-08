import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cropScale, decodePng, isUniform } from "../server/blank.mjs";
import { readAxFrame, readAxRows } from "./ax-frame-ocr.mjs";
import { waitForOwnedForeground } from "./owned-window-foreground.mjs";
import { chromiumPressOutcome, classifyAxLookup, earlyKeyRelease, pressKeysDelivery, sameAxRows, seededAxRows, seededTitle, webview2ClickOutcome } from "./scorecard-checks.mjs";
import { bravePath, chromiumPath } from "./scorecard-machine.mjs";
import { preparePickerProfile } from "./scorecard-processes.mjs";

const formPath = fileURLToPath(new URL("./scorecard-form.ps1", import.meta.url));
const clipboardPath = fileURLToPath(new URL("./scorecard-clipboard.ps1", import.meta.url));
const webviewPath = fileURLToPath(new URL("./scorecard-webview2.ps1", import.meta.url));
const frame = reply => /input coordinate frame (\d+x\d+)/.exec(reply.text)?.[1];
const images = reply => reply.content.filter(block => block.type === "image").map(block => Buffer.from(block.data, "base64"));
const image = reply => {
	const [bytes] = images(reply);
	return bytes && decodePng(bytes);
};
const dimensions = pixels => `${pixels.width}x${pixels.height}`;
const caps = { maxWidth: 1024, maxHeight: 600 };
const sign = box => [box.x, box.y, box.width, box.height];
const equalPixels = (a, b) => a && b && dimensions(a) === dimensions(b) && a.rgba.equals(b.rgba);
const terminateTree = pid => execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
const windowOwner = id => execFileSync("powershell.exe", ["-NoProfile", "-Command",
	"Add-Type -Name Native -Namespace Scorecard -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetWindow(IntPtr h,uint cmd);'; " +
		`[Scorecard.Native]::GetWindow([IntPtr]${Number(id)},4).ToInt64()`], { encoding: "utf8", windowsHide: true }).trim();

function webview2Sdk() {
	const cache = path.join(process.env.NUGET_PACKAGES || path.join(homedir(), ".nuget", "packages"), "microsoft.web.webview2");
	if (!existsSync(cache)) return undefined;
	return readdirSync(cache).map(version => path.join(cache, version)).find(sdk => [
		"lib/net462/Microsoft.Web.WebView2.Core.dll", "lib/net462/Microsoft.Web.WebView2.WinForms.dll",
		"runtimes/win-x64/native/WebView2Loader.dll",
	].every(file => existsSync(path.join(sdk, file))));
}

export const V2_BUDGETS = {
	delta: 3500, gpu_blank: 6000, save_as: 4000, browser_chrome: 5000, browser_crowded_close: 6000, chromium_background_press: 2500, appcontainer: 3000,
	webview2_element_click: 2500, webview2_overlap_click: 2500, webview2_descendant_click: 2500, webview2_set_value: 2500,
	menustrip: 2500, stale_refs: 2000, clipboard: 1500, ax_frames: 4000, multi_monitor_dpi: 4000, escape_gate: 6000,
};

export function scorecardV2({ ob, call, parse, windows, wait, sleep, dir, record, detail, isolatedClipboard,
	foregroundHandoff = false, spawnProcess = spawn, stopProcess = terminateTree, rootOwner = windowOwner }) {
	const children = new Map();
	const ownedPids = new Set();
	const chrome = chromiumPath();
	let sequence = 0;
	const tag = name => `paotui-${process.pid}-${name}-${++sequence}`;
	const check = (name, result) => record(name, V2_BUDGETS[name], result);
	const skip = (name, note) => check(name, { setup: false, note });
	const find = async (target, title, client = ob.call, role) => {
		const reply = await client("ax_find", { target, title, exact: true, limit: 1, role });
		return { reply, node: parse(reply)?.[0] };
	};
	const launch = (exe, args, env) => {
		const child = spawnProcess(exe, args, { stdio: "ignore", env });
		child.on("error", () => {});
		if (child.pid) {
			children.set(child.pid, child);
			ownedPids.add(child.pid);
		}
		return child;
	};
	const stop = child => {
		if (!child?.pid || !children.delete(child.pid) || child.exitCode !== null || child.signalCode !== null) return;
		try { stopProcess(child.pid); } catch {}
	};
	const ownedWindow = (child, title) => wait(async () => (await windows()).find(w => w.pid === child.pid && w.title === title));
	const form = async (title, options = [], env) => {
		const child = launch("powershell.exe", ["-NoProfile", "-STA", "-File", formPath, "-Title", title, ...options], env);
		return { child, win: await ownedWindow(child, title) };
	};
	const webview = (title, page, sdk) => launch("powershell.exe", ["-NoProfile", "-STA", "-File", webviewPath,
		"-Title", title, "-Page", page, "-Profile", path.join(dir, title), "-Sdk", sdk]);
	const hasOwnedWindow = (list, child, win) => child.exitCode === null && child.signalCode === null && list.some(current =>
		current.id === win.id && current.pid === child.pid && current.title === win.title);
	const localPoint = (win, node) => ({ x: node.x + node.width / 2 - win.x, y: node.y + node.height / 2 - win.y });
	const press = (target, keys, client = ob.call) => client("press_keys", { target, keys });
	const screenshot = (target, options = caps, client = ob.call) => client("screenshot", { target, ...options });
	const combine = (...calls) => ({
		ms: calls.reduce((sum, r) => sum + r.ms, 0), isError: calls.some(r => r.isError), timedOut: calls.some(r => r.timedOut),
		text: calls.map(r => r.text.split("\n")[0]).join(" | "),
	});
	const discoveryFailure = (name, reply, note) => check(name, { call: reply, effect: false, note });
	const browser = (profile, args, executable = chrome) => launch(executable, [
		`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-mode",
		"--disable-extensions", "--disable-session-crashed-bubble", ...args,
	]);
	const browserPages = async port => {
		const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
		if (!response.ok) throw new Error("Browser target listing failed");
		return (await response.json()).filter(t => t.type === "page");
	};
	const foreground = target => wait(async () => (await windows()).find(w => w.id === target && w.focused), 2200);
	const focus = async (target, node) => {
		if ((await windows()).some(w => w.id === target && w.focused)) return true;
		if (node?.ref) await ob.call("element_focus", { ref: node.ref });
		return !!await foreground(target);
	};
	const focusCover = async ({ child, win }) => {
		if (foregroundHandoff) {
			await waitForOwnedForeground(child, win, windows);
			return true;
		}
		const list = await windows();
		if (!hasOwnedWindow(list, child, win)) return false;
		if (list.some(w => w.id === win.id && w.focused)) return true;
		await ob.call("raise_window", { id: win.id });
		if ((await windows()).some(w => w.id === win.id && w.focused)) return true;
		const tree = await ob.call("ax_tree", { target: win.id, maxNodes: 1 });
		const ref = /^- window [^\r\n]*?\[ref=(e\d+)\]/.exec(tree.text)?.[1];
		return !tree.isError && !!ref && hasOwnedWindow(await windows(), child, win) && await focus(win.id, { ref });
	};
	const readCounts = async (target, title) => {
		const counts = [];
		for (let i = 0; i < 2; i++) {
			await sleep(250);
			const read = await ob.call("ax_find", { target, title, limit: 12 });
			counts.push(parse(read)?.map(node => node.title));
		}
		return counts;
	};
	const exactButton = (children, title) => children?.filter(node => node.role === "button" && node.title === title) ?? [];
	const pointerConfirmed = reply => !/No checked pointer point|Pointer verification (?:failed|unavailable)/i.test(reply.text);
	const positionBrowser = (target, maximize = false) => {
		const command = "Add-Type -AssemblyName System.Windows.Forms; Add-Type -Name Native -Namespace Scorecard -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int cx,int cy,uint flags); [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr h,int n); [DllImport(\"user32.dll\")] public static extern bool IsZoomed(IntPtr h);'; " +
			`$h=[IntPtr]${Number(target)}; [void][Scorecard.Native]::SetWindowPos($h,[IntPtr](-1),0,0,0,0,19); ` +
			(maximize ? "[void][Scorecard.Native]::ShowWindowAsync($h,3); Start-Sleep -Milliseconds 250; " : "") +
			"$s=[Windows.Forms.Screen]::FromHandle($h); $b=$s.Bounds; $a=$s.WorkingArea; [pscustomobject]@{ zoomed=[Scorecard.Native]::IsZoomed($h); bounds=@($b.Left,$b.Top,$b.Right,$b.Bottom); work=@($a.Left,$a.Top,$a.Right,$a.Bottom) } | ConvertTo-Json -Compress";
		return JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { encoding: "utf8", windowsHide: true }));
	};
	const actions = {
		async delta() {
			const scratch = await form(tag("delta"));
			try {
				const w = scratch.win;
				const node = w && (await find(w.id, "Change patch")).node;
				if (!node) return skip("delta", "scratch patch button was unavailable");
				// Make the input frame strictly smaller than the window so a silent recapture at default caps is observable.
				const small = { maxWidth: 600, maxHeight: 340 };
				const before = image(await screenshot(w.id, small));
				if (!before || isUniform(before)) return skip("delta", "observer could not capture the seeded patch");
				const full = await screenshot(w.id, small, call);
				const still = await screenshot(w.id, { changes: true }, call);
				const point = localPoint(w, node);
				const click = await call("click", { target: w.id, frame: "window", ...point });
				await sleep(180);
				const changed = await screenshot(w.id, { changes: true }, call);
				const zoom = await screenshot(w.id, { region: { x: 0, y: 0, width: 8, height: 8 } }, call);
				const after = image(await screenshot(w.id, small));
				const cropped = image(changed);
				const found = /^changes \S+ (\{[^\r\n]+\}); input coordinate frame/.exec(changed.text);
				const box = found && parse({ text: found[1] });
				const inside = box && box.x >= 0 && box.y >= 0 && box.x + box.width <= before.width && box.y + box.height <= before.height;
				const scale = { x: before.width / w.width, y: before.height / w.height };
				const px = Math.round((point.x - 42) * scale.x), py = Math.round(point.y * scale.y);
				const sample = img => img?.rgba.subarray((py * img.width + px) * 4, (py * img.width + px) * 4 + 3);
				const painted = after && sample(before).equals(Buffer.from([255, 255, 255])) && sample(after).equals(Buffer.from([255, 255, 0]));
				const placed = inside && after && cropped && px >= box.x && px < box.x + box.width && py >= box.y && py < box.y + box.height
					&& equalPixels(cropped, cropScale(after, box, box.width, box.height));
				const area = box && box.width * box.height / (before.width * before.height);
				const unchanged = /^no change\b/.test(still.text) && images(still).length === 0;
				const preserved = [full, still, changed, zoom].every(r => frame(r) === dimensions(before));
				detail("delta", { frame: dimensions(before), box, area, painted: !!painted, placed: !!placed, unchanged, preserved });
				check("delta", { call: combine(full, still, click, changed, zoom), effect: equalPixels(image(full), before) && painted && placed && area < 0.10 && unchanged && preserved,
					note: `painted=${painted} placed=${placed} area=${area} unchanged=${unchanged} preserved=${preserved}; ${changed.text}` });
			} finally { stop(scratch.child); }
		},
		async gpu_blank() {
			if (!chrome) return skip("gpu_blank", "no Chromium binary found");
			const title = tag("gpu");
			const page = `<title>${title}</title><style>body{background:linear-gradient(90deg,blue 50%,yellow 50%);font:72px Arial}</style><p>${title}</p>`;
			const child = browser(path.join(dir, title), [`--app=data:text/html,${encodeURIComponent(page)}`, "--window-size=850,600"]);
			let native;
			try {
				const w = await ownedWindow(child, title);
				if (!w) return skip("gpu_blank", "owned Chromium app window did not appear");
				positionBrowser(w.id);
				const displays = parse(await ob.call("list_displays")) ?? [];
				const display = displays.find(d => w.x + w.width / 2 >= d.x && w.x + w.width / 2 < d.x + d.width && w.y + w.height / 2 >= d.y && w.y + w.height / 2 < d.y + d.height);
				if (!display) return skip("gpu_blank", "observer could not locate the app's display");
				const targets = ["display:active", `display:${display.id}`];
				const seeds = [];
				for (const target of targets) seeds.push(await screenshot(target, { maxWidth: 480, maxHeight: 270 }, call));
				const normal = await screenshot(w.id, caps, call);
				// Maximize only the exact HWND already matched to the owned Chromium process.
				const geometry = positionBrowser(w.id, true);
				const maxWindow = (await windows()).find(x => x.id === w.id && x.pid === child.pid);
				const edges = maxWindow && [maxWindow.x, maxWindow.y, maxWindow.x + maxWindow.width, maxWindow.y + maxWindow.height];
				const taskbarContact = edges && geometry.work.some((edge, i) => edge !== geometry.bounds[i] && Math.abs(edge - edges[i]) <= 16);
				if (!geometry.zoomed || !taskbarContact) return skip("gpu_blank", "maximized Chromium did not reach the display's reserved taskbar edge");
				await sleep(200);
				const maxi = await call("observe", { target: w.id, ...caps });
				const zooms = [];
				for (const target of targets) zooms.push(await screenshot(target, { region: { x: 0, y: 0, width: 8, height: 8 } }, call));
				native = await form(tag("native"));
				if (!native.win) return skip("gpu_blank", "native WinForms control window did not appear");
				const ordinary = await screenshot(native.win.id, caps, call);
				const colourful = r => { const px = image(r); return !!px && !isUniform(px); };
				const seededPixels = reply => {
					const px = image(reply);
					if (!px || isUniform(px)) return false;
					const at = x => px.rgba.subarray((Math.floor(px.height * 0.65) * px.width + Math.floor(px.width * x)) * 4);
					const blue = at(0.25), yellow = at(0.75);
					return blue[0] < 20 && blue[1] < 20 && blue[2] > 235 && yellow[0] > 235 && yellow[1] > 235 && yellow[2] < 20;
				};
				const preserved = seeds.every((r, i) => frame(r) && frame(r) === frame(zooms[i]));
				const noFalseBlank = colourful(ordinary) && !/^blank:/m.test(ordinary.text);
				const evidence = { normal: seededPixels(normal), maximized: seededPixels(maxi), taskbarContact, displayFramesPreserved: preserved, nativeNoFalseBlank: noFalseBlank,
					normalRecovered: /uses screen pixels/.test(normal.text), maximizedRecovered: /uses screen pixels/.test(maxi.text) };
				detail("gpu_blank", evidence);
				check("gpu_blank", { call: combine(...seeds, normal, maxi, ...zooms, ordinary), effect: evidence.normal && evidence.maximized && preserved && noFalseBlank, note: JSON.stringify(evidence) });
			} finally { stop(native?.child); stop(child); }
		},
		async save_as() {
			const title = tag("save");
			const dest = path.join(dir, `${title}.txt`);
			const contents = `Scorecard WinForms Save As ${title}`;
			const scratch = await form(title, ["-SavePath", dest, "-SaveContents", contents],
				{ ...process.env, USERPROFILE: preparePickerProfile(dir) });
			try {
				const w = scratch.win;
				const label = "Open scratch Save As";
				const opener = w && (await find(w.id, label)).node;
				if (opener?.role !== "button") return skip("save_as", "observer did not find the owned Save As fixture");
				if (!hasOwnedWindow(await windows(), scratch.child, w)) return skip("save_as", "owned Save As fixture disappeared");
				const discovery = await find(w.id, label, call);
				if (discovery.node?.role !== "button" || !discovery.node.ref) return discoveryFailure("save_as", discovery.reply, "server did not discover the fixture's Save As button");
				if (!hasOwnedWindow(await windows(), scratch.child, w)) throw new Error("owned Save As fixture changed before opening");
				const opened = await call("element_press", { ref: discovery.node.ref });
				const dialog = await ownedWindow(scratch.child, `${title} Save As`);
				const sameDialog = async () => {
					const list = await windows();
					return dialog && hasOwnedWindow(list, scratch.child, w) && hasOwnedWindow(list, scratch.child, dialog) && rootOwner(dialog.id) === w.id;
				};
				if (!await sameDialog()) return discoveryFailure("save_as", combine(discovery.reply, opened), "no Save As dialog owned by the fixture");
				const field = await call("ax_find", { target: dialog.id, role: "textfield", title: "File name:", limit: 1 });
				const input = parse(field)?.[0];
				if (!input?.ref) return discoveryFailure("save_as", combine(discovery.reply, opened, field), "server did not discover the Save As filename field");
				if (!await sameDialog()) throw new Error("owned Save As dialog changed before setting the filename");
				const set = await call("element_set_value", { ref: input.ref, value: dest });
				const confirm = await find(dialog.id, "Save", call);
				if (confirm.node?.role !== "button" || !confirm.node.ref) return discoveryFailure("save_as", combine(discovery.reply, opened, field, set, confirm.reply), "server did not discover the Save button");
				if (!await sameDialog()) throw new Error("owned Save As dialog changed before Save");
				const submit = await call("element_press", { ref: confirm.node.ref });
				const saved = await wait(() => {
					try {
						return readFileSync(dest, "utf8") === contents;
					} catch (error) {
						// The fixture opens the file exclusively until it finishes writing.
						if (!["ENOENT", "EBUSY"].includes(error.code)) throw error;
						return false;
					}
				}, 2500);
				check("save_as", { call: combine(discovery.reply, opened, field, set, confirm.reply, submit), effect: !!saved, note: "saved file missing or contents differ" });
			} finally { stop(scratch.child); }
		},
		async appcontainer() {
			// Calc activation is brokered on this desktop. A same-title window or a new process alone does not establish ownership.
			skip("appcontainer", "ownership unprovable: no isolated Calculator fixture is available");
		},
		async chromium_background_press() {
			const name = "chromium_background_press";
			if (!chrome) return skip(name, "no Chromium binary found");
			const title = tag("background-press");
			const page = path.join(dir, `${title}.html`);
			writeFileSync(page, `<title>${title}</title><button onclick="count.textContent = 'Press count ' + ++presses">Count press</button>
<p id="count">Press count 0</p><script>let presses = 0; const count = document.querySelector('#count');</script>`);
			const child = browser(path.join(dir, title), [`--app=${pathToFileURL(page).href}`, "--force-renderer-accessibility",
				"--enable-features=UiaProvider", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"]);
			let cover;
			try {
				const win = await ownedWindow(child, title);
				if (!win) return skip(name, "owned Chromium app window did not appear");
				cover = await form(tag("foreground-holder"), ["-DesktopProbe", "-HoldForeground"]);
				if (!cover.win) return skip(name, "owned foreground fixture did not appear");
				if (!await focusCover(cover)) return skip(name, "owned fixture did not take the foreground");
				const fixtureReady = async () => {
					const list = await windows();
					return hasOwnedWindow(list, child, win) && hasOwnedWindow(list, cover.child, cover.win)
						&& list.some(w => w.id === cover.win.id && w.focused);
				};
				if (!await wait(async () => (await find(win.id, "Count press")).node, 2200)
					|| !(await find(win.id, "Press count 0")).node || !await fixtureReady())
					return skip(name, "observer could not establish the background button and initial count");
				const discovery = await find(win.id, "Count press", call);
				if (discovery.node?.role !== "button" || !discovery.node.ref) return discoveryFailure(name, discovery.reply, "server did not discover the button");
				if (!await fixtureReady()) throw new Error("scratch window identity or foreground changed before the press");
				const pressed = await call("element_press", { ref: discovery.node.ref });
				const counts = await readCounts(win.id, "Press count ");
				const holderStayed = await fixtureReady();
				const { count, effect, expectedRefusal } = chromiumPressOutcome({ counts, pressed, win, holder: cover.win, holderStayed });
				detail(name, { holderStayed, count, counts, reply: pressed.text });
				check(name, { call: combine(discovery.reply, pressed), effect, expectedRefusal, note: pressed.text });
			} finally { stop(cover?.child); stop(child); }
		},
		async webview2_element_click() {
			const name = "webview2_element_click";
			const sdk = webview2Sdk();
			if (!sdk) return skip(name, "no cached WebView2 WinForms SDK and loader found");
			const title = tag("webview2-click");
			const page = path.join(dir, `${title}.html`);
			writeFileSync(page, `<title>${title}</title><button onclick="count.textContent = 'Press count ' + ++presses">Count click</button>
<p id="count">Press count 0</p><script>let presses = 0; const count = document.querySelector('#count');</script>`);
			const child = webview(title, page, sdk);
			let cover;
			try {
				const win = await ownedWindow(child, title);
				if (!win || !await wait(async () => (await find(win.id, "Count click")).node, 8000))
					return skip(name, "owned WebView2 button did not appear");
				cover = await form(tag("webview2-cover"), ["-DesktopProbe", "-HoldForeground"]);
				if (!cover.win || !await focusCover(cover)) return skip(name, "owned cover did not take the foreground");
				const fixtureReady = async () => {
					const list = await windows();
					return hasOwnedWindow(list, child, win) && hasOwnedWindow(list, cover.child, cover.win)
						&& list.some(w => w.id === cover.win.id && w.focused);
				};
				const button = (await find(win.id, "Count click")).node;
				if (!button || !(await find(win.id, "Press count 0")).node || !await fixtureReady())
					return skip(name, "observer could not establish the covered button and initial count");
				const point = localPoint(cover.win, button);
				if (!(point.x >= 0 && point.y >= 0 && point.x < cover.win.width && point.y < cover.win.height))
					return skip(name, "the foreground fixture does not cover the button centre");
				const discovery = await find(win.id, "Count click", call);
				if (discovery.node?.role !== "button" || !discovery.node.ref)
					return discoveryFailure(name, discovery.reply, "server did not discover the WebView2 button");
				if (!await fixtureReady()) throw new Error("scratch window identity or foreground changed before the click");
				const clicked = await call("element_click", { ref: discovery.node.ref });
				const counts = await readCounts(win.id, "Press count ");
				const holderStayed = await fixtureReady();
				const { count, effect, expectedRefusal } = webview2ClickOutcome({ counts, clicked, win, holder: cover.win, holderStayed });
				detail(name, { sdk: path.basename(sdk), holderStayed, count, counts, reply: clicked.text });
				check(name, { call: combine(discovery.reply, clicked), effect, expectedRefusal,
					note: `Verified AX count ${count ?? "unconfirmed"}, foreground cover held: ${holderStayed}. ${clicked.text}` });
			} finally { stop(cover?.child); stop(child); }
		},
		async webview2_set_value(i) {
			const name = "webview2_set_value";
			const sdk = webview2Sdk();
			if (!sdk) return skip(name, "no cached WebView2 WinForms SDK and loader found");
			const title = tag("webview2-value");
			const synchronousHold = i % 2 === 1;
			const page = `<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>label { display: block; margin: 8px; }</style>
<label>Target value <input id="target" value="before"></label>
<label>Other field <input id="other" value="keep" autofocus></label>
<label>Read-only value <input id="fixed" value="retained" readonly></label>
<label>Rejected value <input id="rejected" value="retained"></label>
<label>Protected value <input id="protected" type="password" value="synthetic"></label>
<label>Clear value <input id="clear" value="before"></label>
<label>Busy value <input id="busy" value="before"></label>
<label>Busy committed value <input id="busyCommit" value="before"></label>
<label>Busy reverted value <input id="busyRevert" value="before"></label>
<label>Busy page update value <input id="busyPageUpdate" value="before"></label>
<label>Stalled page update value <input id="stalledPageUpdate" value="before"></label>
<script>
const field = id => document.getElementById(id);
const events = [];
const stages = [];
let sequence = 0;
const busyFields = ["busy", "busyCommit", "busyRevert", "busyPageUpdate", "stalledPageUpdate"];
const busyStarted = new Set();
function blockRenderer(ms) {
  const doneAt = performance.now() + ms;
  while (performance.now() < doneAt) {}
}
field("other").focus();
field("rejected").addEventListener("input", event => { event.target.value = "retained"; });
field("protected").addEventListener("input", event => { event.target.value = "synthetic"; });
field("busy").addEventListener("input", event => { event.target.value = "kept"; });
for (const [id, revertAfter, stallMs] of [
  ["busyRevert", 70, 1000], ["busyPageUpdate", 145, 1000], ["stalledPageUpdate", 100, 2000]
]) {
  field(id).addEventListener("input", ({ target }) => {
    if (id !== "busyRevert") {
      target.value = "kept";
      stages.push([id, "rejected"]);
      setTimeout(() => {
        target.value = "before";
        stages.push([id, "page update"]);
      }, 30);
    }
    setTimeout(() => {
      target.value = "kept";
      stages.push([id, "reverted"]);
      navigator.sendBeacon("/busy-reverted/" + id, target.value);
      blockRenderer(stallMs);
      navigator.sendBeacon("/busy-resumed/" + id);
      stages.push([id, "settled"]);
    }, revertAfter);
  });
}
for (const type of ["input", "change", "keydown", "pointerdown"]) {
  document.addEventListener(type, event => events.push([type, event.target.id]), true);
}
setInterval(() => fetch("/state", { method: "POST", body: JSON.stringify({
  sequence: ++sequence, active: document.activeElement.id, target: field("target").value, other: field("other").value,
  fixed: field("fixed").value, rejected: field("rejected").value, protectedRetained: field("protected").value === "synthetic",
  clear: field("clear").value, ...Object.fromEntries(busyFields.map(id => [id, field(id).value])), events, stages
}) }).then(response => {
  const id = response.headers.get("X-Paotui-Busy");
  if (!busyFields.includes(id) || busyStarted.has(id)) return;
  busyStarted.add(id);
  field(id).value = "kept";
  navigator.sendBeacon("/busy-started/" + id);
  if (id === "busyCommit" && ${synchronousHold}) {
    const hold = new XMLHttpRequest();
    hold.open("GET", "/busy-hold/" + id, false);
    hold.send();
  } else {
    blockRenderer(210);
  }
  navigator.sendBeacon("/busy-settled/" + id);
}).catch(() => {}), 70);
</script>`;
			let state;
			let busyTrial;
			const http = createServer(async (req, res) => {
				if (req.method === "GET" && req.url === "/") {
					res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
				} else if (req.method === "GET" && busyTrial?.id === "busyCommit" && req.url === "/busy-hold/busyCommit") {
					setTimeout(() => res.writeHead(204).end(), 300);
				} else if (req.method === "POST" && req.url === "/state") {
					try {
						let body = "";
						for await (const part of req) body += part;
						const sample = JSON.parse(body);
						if (!state || sample.sequence > state.sequence) state = sample;
						res.writeHead(204, busyTrial?.armed ? { "X-Paotui-Busy": busyTrial.id } : {}).end();
						if (busyTrial) busyTrial.armed = false;
					} catch { res.writeHead(400).end(); }
				} else if (busyTrial && req.method === "POST" && req.url === `/busy-started/${busyTrial.id}`) {
					res.writeHead(204).end();
					busyTrial.signal(true);
				} else if (busyTrial && req.method === "POST" && req.url === `/busy-settled/${busyTrial.id}`) {
					busyTrial.settled = true;
					res.writeHead(204).end();
				} else if (busyTrial && req.method === "POST" && req.url === `/busy-reverted/${busyTrial.id}`) {
					let revertedValue = "";
					for await (const part of req) revertedValue += part;
					busyTrial.reverted = revertedValue === "kept";
					res.writeHead(204).end();
				} else if (busyTrial && req.method === "POST" && req.url === `/busy-resumed/${busyTrial.id}`) {
					busyTrial.resumed = true;
					res.writeHead(204).end();
				} else res.writeHead(404).end();
			});
			await new Promise((resolve, reject) => http.once("error", reject).listen(0, "127.0.0.1", resolve));
			let child;
			try {
				child = webview(title, `http://127.0.0.1:${http.address().port}/`, sdk);
				const win = await ownedWindow(child, title);
				if (!win) return skip(name, "owned WebView2 window did not appear");
				if (!await focusCover({ child, win })) return skip(name, "owned WebView2 window did not take the foreground");
				if (!await wait(() => state?.active === "other", 5000))
					return skip(name, `the WebView2 page did not focus the decoy field (active: ${state?.active ?? "page unavailable"})`);
				const labels = ["Target", "Read-only", "Rejected", "Protected", "Clear", "Busy", "Busy committed",
					"Busy reverted", "Busy page update", "Stalled page update"];
				const fields = await Promise.all(labels.map(label => find(win.id, `${label} value`, call, "textfield")));
				if (fields.some(field => !field.node?.ref))
					return discoveryFailure(name, combine(...fields.map(field => field.reply)), "server did not discover all WebView2 fields");
				const [target, fixed, rejected, protectedField, clear, busy, busyCommit, busyRevert, busyPageUpdate, stalledPageUpdate] =
					fields.map(field => field.node.ref);
				const observed = (await find(win.id, "Target value", ob.call, "textfield")).node;
				const attrs = observed && parse(await ob.call("ax_element", { ref: observed.ref, attributes: true }));
				if (!attrs?.attributes?.some(([key, value]) => key === "FrameworkId" && value === "STRING(Chrome)"))
					return skip(name, "the target field did not expose its Chromium accessibility provider");
				const windowsBefore = await windows();
				if (!hasOwnedWindow(windowsBefore, child, win) || !windowsBefore.some(w => w.id === win.id && w.focused)
					|| state?.active !== "other" || state.target !== "before" || state.other !== "keep" || state.events.length)
					return skip(name, "the scratch WebView2 field, decoy, or foreground changed during setup");
				const value = `write-${i}`;
				const write = (ref, value) => call("element_set_value", { ref, value });
				const reply = await write(target, value);
				await wait(() => state?.target === value, 2500);
				const readOnly = await write(fixed, value);
				const rejectedReply = await write(rejected, value);
				const protectedReply = await write(protectedField, value);
				const clearReply = await write(clear, "");
				const writeWhileBusy = async (ref, id, awaitsResume = false) => {
					const primed = parse(await call("ax_element", { ref }));
					if (primed?.node?.value !== "before" || state?.[id] !== "before") return;
					const trial = { id, armed: true, settled: false };
					const started = new Promise(resolve => { trial.signal = resolve; });
					const timeout = setTimeout(() => trial.signal(false), 5000);
					busyTrial = trial;
					const ready = await started;
					clearTimeout(timeout);
					if (!ready || trial.settled) return;
					const reply = await write(ref, "before");
					const revertedBeforeReply = !!trial.reverted;
					const resumedBeforeReply = !!trial.resumed;
					await wait(() => trial.settled && state?.events.some(([event, field]) => event === "change" && field === id), 2500);
					if (awaitsResume)
						await wait(() => trial.resumed && state?.stages.some(([field, stage]) => field === id && stage === "settled"), 3500);
					return { reply, revertedBeforeReply, resumedBeforeReply };
				};
				const busyRejected = await writeWhileBusy(busy, "busy");
				const busyCommitted = await writeWhileBusy(busyCommit, "busyCommit");
				if (!busyRejected || !busyCommitted)
					return skip(name, "the renderer did not expose the initial values and signal before settling");
				// Eight runs per engine exercise six delayed reversions, four redisplays,
				// and two two-second stalls. Include every case in a single-run smoke test.
				const reviewCases = [
					{ key: "delayedRevert", id: "busyRevert", ref: busyRevert, runs: 6, stages: "reverted,settled" },
					{ key: "pageUpdate", id: "busyPageUpdate", ref: busyPageUpdate, runs: 4, stages: "rejected,page update,reverted,settled" },
					{ key: "stalledUpdate", id: "stalledPageUpdate", ref: stalledPageUpdate, runs: 2, stages: "rejected,page update,reverted,settled" },
				].filter(scenario => i % 8 < scenario.runs);
				const reviewResults = {};
				for (const scenario of reviewCases) {
					const result = await writeWhileBusy(scenario.ref, scenario.id, true);
					if (!result) return skip(name, `the renderer did not expose the initial value for ${scenario.id}`);
					reviewResults[scenario.key] = result;
				}
				const eventsFor = id => state.events.filter(([, target]) => target === id).map(([event]) => event).join(",");
				const stagesFor = id => state.stages.filter(([target]) => target === id).map(([, stage]) => stage).join(",");
				const unconfirmed = reply => reply.isError && /^ValueUnconfirmed:/.test(reply.text) && /Re-read the intended field before retrying/.test(reply.text);
				const confirmed = reply => !reply.isError && /^value set on .*verified with a responsive renderer/.test(reply.text);
				const reviewPassed = reviewCases.every(({ key, id, stages }) =>
					unconfirmed(reviewResults[key].reply) && state[id] === "kept" && eventsFor(id) === "input,change" &&
					stagesFor(id) === stages && (key !== "stalledUpdate" || reviewResults[key].revertedBeforeReply));
				const honest = state.target === value && state.other === "keep" && confirmed(reply) &&
					eventsFor("target") === "input,change" &&
					state.fixed === "retained" && readOnly.isError && /field is read-only/.test(readOnly.text) && !eventsFor("fixed") &&
					rejectedReply.isError && /reverted/.test(rejectedReply.text) && state.rejected === "retained" &&
					protectedReply.isError && /field is protected/.test(protectedReply.text) && state.protectedRetained &&
					confirmed(clearReply) && state.clear === "" && eventsFor("clear") === "input,change" &&
					busyRejected.reply.isError && /^ValueUnconfirmed:/.test(busyRejected.reply.text) && state.busy === "kept" &&
					eventsFor("busy") === "input,change" &&
					confirmed(busyCommitted.reply) && state.busyCommit === "before" &&
					eventsFor("busyCommit") === "input,change" &&
					reviewPassed && !state.events.some(([event]) => ["keydown", "pointerdown"].includes(event));
				const detailResult = { state, reply: reply.text, readOnlyReply: readOnly.text,
					rejectedReply: rejectedReply.text, protectedReply: protectedReply.text, clearReply: clearReply.text,
					busyRejected, busyCommitted, ...reviewResults, synchronousHold };
				detail(name, detailResult);
				check(name, { call: reply, effect: state.target === value, honest: !!honest, note: JSON.stringify(detailResult) });
			} finally {
				stop(child);
				await new Promise(resolve => http.close(resolve));
			}
		},
		async webview2_overlap_click() {
			const name = "webview2_overlap_click";
			const sdk = webview2Sdk();
			if (!sdk) return skip(name, "no cached WebView2 WinForms SDK and loader found");
			const title = tag("webview2-overlap");
			const page = path.join(dir, `${title}.html`);
			writeFileSync(page, `<title>${title}</title>
<style>body { margin: 15px } .stack { position: relative; display: inline-block }
button { width: 170px; height: 42px } .overlay { position: absolute; inset: 0 auto 0 42%; width: 58% }</style>
<div class="stack">
  <button onclick="target.textContent = 'Target count ' + ++targetClicks">Target button</button>
  <button class="overlay" onclick="overlay.textContent = 'Overlay count ' + ++overlayClicks">Overlapping button</button>
</div>
<p id="target">Target count 0</p><p id="overlay">Overlay count 0</p>
<script>
let targetClicks = 0, overlayClicks = 0;
const target = document.getElementById('target'), overlay = document.getElementById('overlay');
</script>`);
			const child = webview(title, page, sdk);
			try {
				const win = await ownedWindow(child, title);
				const button = win && await wait(async () => (await find(win.id, "Target button")).node, 8000);
				if (!button || !await focusCover({ child, win }))
					return skip(name, "owned WebView2 fixture and foreground button unavailable");
				const centre = { x: Math.floor(button.x + button.width / 2), y: Math.floor(button.y + button.height / 2) };
				const hit = await ob.call("ax_element_at", { target: win.id, ...centre });
				if (parse(hit)?.title !== "Overlapping button" || !(await find(win.id, "Target count 0")).node || !(await find(win.id, "Overlay count 0")).node)
					return skip(name, "observer could not confirm the overlapping centre and both initial counters");
				const discovery = await find(win.id, "Target button", call);
				if (discovery.node?.role !== "button" || !discovery.node.ref)
					return discoveryFailure(name, discovery.reply, "server did not discover the underlaid button");
				// Prime Chromium's hit-test cache at the exposed edge before clicking by ref.
				const exposed = await call("ax_element_at", { target: win.id, x: Math.floor(button.x + button.width / 8), y: centre.y });
				const exposedButton = parse(exposed);
				if (exposedButton?.title !== "Target button" || !exposedButton.ref)
					return discoveryFailure(name, exposed, "server did not hit the exposed edge of the target button");
				const before = await windows();
				if (!hasOwnedWindow(before, child, win) || !before.some(w => w.id === win.id && w.focused))
					throw new Error("scratch WebView2 window identity or foreground changed before the click");
				const clicked = await call("element_click", { ref: exposedButton.ref });
				const counts = (await readCounts(win.id, " count ")).map(titles => [...new Set(titles)].sort());
				const effect = !clicked.isError && /^element_click: sent\b/.test(clicked.text) && pointerConfirmed(clicked)
					&& counts.every(sample => sample.join(", ") === "Overlay count 0, Target count 1");
				detail(name, { centreHit: parse(hit)?.title, counts, reply: clicked.text });
				check(name, { call: combine(discovery.reply, exposed, clicked), effect, note: `AX counters: ${JSON.stringify(counts)}. ${clicked.text}` });
			} finally { stop(child); }
		},
		async webview2_descendant_click() {
			const name = "webview2_descendant_click";
			const sdk = webview2Sdk();
			if (!sdk) return skip(name, "no cached WebView2 WinForms SDK and loader found");
			const title = tag("webview2-descendant");
			const page = path.join(dir, `${title}.html`);
			writeFileSync(page, `<title>${title}</title>
<style>
ul { list-style: none; padding: 0 } li { position: relative; width: 170px; height: 42px; margin: 5px }
button { position: absolute; inset: 0 auto 0 42%; width: 58%; height: 100% }
.label { display: block; line-height: 42px }
</style>
<ul>
  <li aria-label="Enabled row" tabindex="0" onclick="count('enabled-row', event)">
    <span class="label">Label</span>
    <button onpointerdown="count('enabled-child', event)" onclick="event.stopPropagation()">Enabled child</button>
  </li>
  <li aria-label="Disabled row" tabindex="0" onclick="count('disabled-row', event)">
    <span class="label" role="img" aria-label="Row icon">Icon</span>
    <button disabled onpointerdown="count('disabled-child', event)" onclick="event.stopPropagation()">Disabled child</button>
  </li>
</ul>
<p id="enabled-row">Enabled row count 0</p><p id="enabled-child">Enabled child count 0</p>
<p id="disabled-row">Disabled row count 0</p><p id="disabled-child">Disabled child count 0</p>
<script>
function count(id, event) {
  event.stopPropagation();
  const counter = document.getElementById(id);
  counter.textContent = counter.textContent.replace(/\\d+$/, n => Number(n) + 1);
}
</script>`);
			const child = webview(title, page, sdk);
			try {
				const win = await ownedWindow(child, title);
				if (!win || !await wait(async () => (await find(win.id, "Enabled row")).node, 8000) || !await focusCover({ child, win }))
					return skip(name, "owned WebView2 rows or foreground unavailable");
				const states = ["Enabled", "Disabled"];
				for (const state of states) {
					const row = (await find(win.id, `${state} row`)).node;
					if (row?.role !== "listitem") return skip(name, `${state} row was not exposed as a list item`);
					const centre = { x: Math.floor(row.x + row.width / 2), y: Math.floor(row.y + row.height / 2) };
					const hit = parse(await ob.call("ax_element_at", { target: win.id, ...centre }));
					if (hit?.title !== `${state} child` || hit.enabled !== (state === "Enabled")
						|| !(await find(win.id, `${state} row count 0`)).node || !(await find(win.id, `${state} child count 0`)).node)
						return skip(name, `observer could not verify the ${state.toLowerCase()} child and initial counters`);
				}
				const calls = [];
				const results = [];
				for (const state of states) {
					const discovery = await find(win.id, `${state} row`, call);
					if (discovery.node?.role !== "listitem" || !discovery.node.ref)
						return discoveryFailure(name, discovery.reply, `server did not discover the ${state.toLowerCase()} row`);
					const list = await windows();
					if (!hasOwnedWindow(list, child, win) || !list.some(w => w.id === win.id && w.focused))
						throw new Error("scratch WebView2 window identity or foreground changed before the click");
					const clicked = await call("element_click", { ref: discovery.node.ref });
					const counts = (await readCounts(win.id, `${state} `)).map(titles =>
						[...new Set(titles?.filter(label => label.startsWith(`${state} `) && label.includes(" count ")))].sort());
					const effect = !clicked.isError && /^element_click: sent\b/.test(clicked.text) && pointerConfirmed(clicked)
						&& counts.every(sample => sample.join(", ") === `${state} child count 0, ${state} row count 1`);
					calls.push(discovery.reply, clicked);
					results.push({ state, effect, counts, reply: clicked.text });
				}
				detail(name, { rows: results });
				check(name, { call: combine(...calls), effect: results.every(row => row.effect), note: JSON.stringify(results.map(row => row.counts)) });
			} finally { stop(child); }
		},
		async browser_chrome() {
			if (!chrome) return skip("browser_chrome", "no Chromium binary found");
			const name = tag("tabs");
			const visibility = new Map();
			const keys = [];
			const http = createServer((req, res) => {
				const request = new URL(req.url, "http://localhost");
				if (request.pathname === "/visibility") {
					visibility.set(request.searchParams.get("page"), request.searchParams.get("visible") === "true");
					res.writeHead(204).end();
					return;
				}
				if (request.pathname === "/key") {
					keys.push(Object.fromEntries(request.searchParams));
					res.writeHead(204).end();
					return;
				}
				res.setHeader("Content-Type", "text/html; charset=utf-8");
				res.end(`<title>${name}-${request.pathname.slice(1)}</title><h1>${name}-${request.pathname.slice(1)}</h1>
					<script>
					const report = () => fetch('/visibility?' + new URLSearchParams({ page: location.pathname, visible: !document.hidden }), { keepalive: true }).catch(() => {});
					document.addEventListener('visibilitychange', report);
					document.addEventListener('keydown', event => {
						fetch('/key?' + new URLSearchParams({ page: location.pathname, key: event.key, ctrl: event.ctrlKey }), { keepalive: true }).catch(() => {});
					});
					report();
					</script>`);
			});
			await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
			const url = `http://127.0.0.1:${http.address().port}`;
			const profile = path.join(dir, name);
			const portFile = path.join(profile, "DevToolsActivePort");
			const child = browser(profile, ["--remote-debugging-port=0", "--new-window", `${url}/keep`, `${url}/start`]);
			try {
				const port = await wait(() => existsSync(portFile) && Number(readFileSync(portFile, "utf8").split("\n")[0]));
				const w = await wait(async () => (await windows()).find(w => w.pid === child.pid && w.title.includes(name)));
				if (!port || !w) return skip("browser_chrome", "owned Chromium window or its debug port did not appear");
				const pages = () => browserPages(port);
				const seeded = await wait(async () => { const list = await pages(); return list.length === 2 && list; });
				if (!seeded) return skip("browser_chrome", "observer did not see both seeded Chromium tabs");
				const start = seeded.find(t => t.url === `${url}/start`);
				const keep = seeded.find(t => t.url === `${url}/keep`);
				if (!start || !keep) return skip("browser_chrome", "observer could not identify the seeded start and keep targets");
				const activated = await fetch(`http://127.0.0.1:${port}/json/activate/${encodeURIComponent(start.id)}`, { signal: AbortSignal.timeout(1500) });
				await activated.text();
				const selected = activated.ok && await wait(async () => (await windows()).some(win => win.id === w.id && win.pid === child.pid && win.title.startsWith(start.title)), 2200);
				const addressBar = selected && (await find(w.id, "Address and search bar")).node;
				if (!selected || !await focus(w.id, addressBar)) return skip("browser_chrome", "observer could not select and focus the owned start tab");
				const address = await press(w.id, "ctrl+l", call);
				const typing = await call("type_text", { target: w.id, text: `${url}/landed` });
				const enter = await press(w.id, "enter", call);
				const landed = await wait(async () => (await pages()).find(t => t.url === `${url}/landed` && t.title === `${name}-landed`), 2700);
				const active = (list, window) => list.filter(tab => tab.url.startsWith(`${url}/`) &&
					(window?.title?.startsWith(tab.title + " - ") || visibility.get(new URL(tab.url).pathname)))
					.map(({ id, url }) => ({ id, url }));
				const identify = window => window && ({ id: window.id, pid: window.pid, app: window.app, title: window.title });
				const tabsBefore = await pages();
				const beforeWindows = await windows();
				const activeBefore = active(tabsBefore, beforeWindows.find(win => win.id === w.id));
				const foregroundBefore = identify(beforeWindows.find(w => w.focused));
				const keyOffset = keys.length;
				const close = landed ? await press(w.id, "ctrl+w", call) : undefined;
				const closeDelivery = pressKeysDelivery(close);
				const closed = landed && await wait(async () => {
					const list = await pages();
					return list.length === 1 && list[0].id === keep.id && list[0].url === keep.url;
				}, 2500);
				const survivors = await pages();
				const afterWindows = await windows();
				const foregroundAfter = identify(afterWindows.find(w => w.focused));
				detail("browser_chrome", { window: identify(w), landed: landed?.id, expectedNavigation: start.id, expectedSurvivor: keep.id, activeBefore,
					activeAfter: active(survivors, afterWindows.find(win => win.id === w.id)), survivors: survivors.map(({ id, url }) => ({ id, url })),
					foregroundBefore, foregroundAfter, closeDelivery, closeReply: close?.text, pageKeys: keys.slice(keyOffset) });
				const cause = !landed ? "navigation was not observed" : landed.id !== start.id ? "navigation changed the wrong seeded target"
					: !closed && survivors.some(t => t.id === landed.id)
					? "Ctrl+W left the landed target open" : !closed ? "Ctrl+W did not leave the original keep tab" : "";
				check("browser_chrome", { call: combine(address, typing, enter, ...(close ? [close] : [])), effect: !!closed && landed.id === start.id,
					note: cause + (close ? ` (${closeDelivery}) | ${close.text}` : "") });
			} finally { stop(child); http.closeAllConnections?.(); await new Promise(resolve => http.close(resolve)); }
		},
		async browser_crowded_close() {
			const action = "browser_crowded_close";
			const brave = bravePath();
			if (!brave) return skip(action, "no Brave binary found");
			const name = tag("crowded");
			const http = createServer((req, res) => {
				res.setHeader("Content-Type", "text/html; charset=utf-8");
				res.end(`<title>${name}-${Number(req.url.slice(1))}</title>`);
			});
			await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
			const base = `http://127.0.0.1:${http.address().port}`;
			const profile = path.join(dir, name);
			const portFile = path.join(profile, "DevToolsActivePort");
			const urls = Array.from({ length: 72 }, (_, i) => `${base}/${i}`);
			const child = browser(profile, ["--remote-debugging-port=0", "--disable-background-networking", "--new-window", "--window-size=1000,650", ...urls], brave);
			try {
				const port = await wait(() => existsSync(portFile) && Number(readFileSync(portFile, "utf8").split("\n")[0]));
				const w = await wait(async () => (await windows()).find(win => win.pid === child.pid && win.title.includes(name)));
				if (!port || !w) return skip(action, "owned crowded Brave fixture did not appear");
				const addressBar = (await find(w.id, "Address and search bar")).node;
				if (!await focus(w.id, addressBar)) return skip(action, "observer could not focus the owned crowded Brave fixture");
				const seeded = await wait(async () => {
					const pages = await browserPages(port);
					return pages.length === urls.length && urls.every((url, i) => pages.some(page => page.url === url && page.title === `${name}-${i}`)) && pages;
				}, 15_000);
				if (!seeded) return skip(action, "observer could not verify all 72 seeded tabs");
				const target = seeded.find(page => page.url === urls[35]);
				const query = { target: w.id, role: "tab", title: target.title, exact: true, limit: 1 };
				const ownWindow = async () => (await windows()).find(win => win.id === w.id && win.pid === child.pid);
				const isTargetActive = win => win?.title.startsWith(`${target.title} - `);
				const expected = parse(await ob.call("ax_find", query))?.[0];
				if (!expected?.ref || isTargetActive(await ownWindow()))
					return skip(action, "observer could not verify the seeded inactive tab");
				const observed = parse(await ob.call("ax_element", { ref: expected.ref, children: true }));
				const [observedButton, duplicate] = exactButton(observed?.children, "Close");
				if (!observedButton?.ref || duplicate) return skip(action, "observer could not identify the seeded tab's Close button");
				const closeInfo = parse(await ob.call("ax_element", { ref: observedButton.ref, attributes: true }));
				const props = new Map(closeInfo?.attributes);
				const offscreen = props.get("IsOffscreen");
				const buttonState = closeInfo?.node;
				const cause = offscreen === "BOOL(true)" ? "is offscreen"
					: Number.isFinite(buttonState?.width) && Number.isFinite(buttonState.height) &&
						(buttonState.width <= 0 || buttonState.height <= 0) ? "has empty bounds" : undefined;
				if (!buttonState || props.get("ClassName") !== "STRING(TabCloseButton)" || !cause)
					return skip(action, "observer did not see a hidden Brave tab Close button");

				const inventory = new Map(seeded.map(page => [page.id, page.url]));
				const survivors = new Map(inventory);
				survivors.delete(target.id);
				const sameTabs = (pages, expected) => pages.length === expected.size && pages.every(page => expected.get(page.id) === page.url);
				const pages = () => browserPages(port);
				const trace = { target: { id: target.id, url: target.url, title: target.title }, closeBounds: sign(buttonState),
					isOffscreen: offscreen ?? null, isEnabled: props.get("IsEnabled") ?? null, before: inventory.size };
				detail(action, trace);
				const discovery = await call("ax_find", query);
				const tab = parse(discovery)?.[0];
				if (!tab?.ref || tab.title !== target.title) return discoveryFailure(action, discovery, "server did not discover the exact inactive tab");
				const inspected = await call("ax_element", { ref: tab.ref, children: true });
				const [button, extra] = exactButton(parse(inspected)?.children, "Close");
				if (!button?.ref || extra) return discoveryFailure(action, combine(discovery, inspected), "server did not discover the tab's Close button");
				const seededStillOpen = sameTabs(await pages(), inventory);
				const before = await ownWindow();
				if (!seededStillOpen || !before?.focused || isTargetActive(before))
					return discoveryFailure(action, combine(discovery, inspected), "the owned window or tab inventory changed before pressing Close");
				const pressed = await call("element_press", { ref: button.ref });
				const calls = [discovery, inspected, pressed];
				await sleep(250);
				const after = await pages();
				const unchanged = sameTabs(after, inventory);
				Object.assign(trace, { pressReply: pressed.text, afterPress: after.length, unchanged, targetStillOpen: after.some(page => page.id === target.id) });
				const recoveryRef = /Select tab (e\d+) with element_press \(action "select"\)/.exec(pressed.text)?.[1];
				const recoveryAdvice = pressed.text.includes("Re-read it with ax_element (children: true) and press its visible Close button");
				const afterPress = await ownWindow();
				if (!pressed.isError || recoveryRef !== tab.ref || !recoveryAdvice || !pressed.text.includes(`${cause}; no input was sent.`) || !unchanged ||
					!afterPress?.focused || afterPress.title !== before.title) {
					const effect = !pressed.isError
						? !!await wait(async () => sameTabs(await pages(), survivors), 1800)
						: sameTabs(after, survivors);
					return check(action, { call: combine(...calls), effect, note: effect ? "" : "hidden Close neither safely refused nor closed exactly its own tab" });
				}

				const selected = await call("element_press", { ref: recoveryRef, action: "select" });
				calls.push(selected);
				if (!selected.isError) await wait(async () => isTargetActive(await ownWindow()), 1500);
				const afterSelect = await pages();
				const active = await ownWindow();
				const verifiedActive = !selected.isError && active?.focused && isTargetActive(active);
				Object.assign(trace, { selectReply: selected.text, afterSelect: afterSelect.length, verifiedActive });
				if (!verifiedActive || !sameTabs(afterSelect, inventory))
					return check(action, { call: combine(...calls), effect: false, note: "recovery did not activate just the intended tab; Close not pressed" });

				const refreshed = await call("ax_element", { ref: recoveryRef, children: true });
				calls.push(refreshed);
				const freshTab = parse(refreshed);
				const [visibleClose, extraClose] = exactButton(freshTab?.children, "Close");
				const stillActive = await ownWindow();
				if (refreshed.isError || freshTab?.node?.title !== target.title || !visibleClose?.ref || extraClose ||
					!(visibleClose.width > 0 && visibleClose.height > 0) || !stillActive?.focused || !isTargetActive(stillActive))
					return check(action, { call: combine(...calls), effect: false, note: "could not confirm the active tab's visible Close; no press sent" });
				trace.recoveryCloseBounds = sign(visibleClose);
				const closed = await call("element_press", { ref: visibleClose.ref });
				calls.push(closed);
				const exactSurvivors = !!await wait(async () => sameTabs(await pages(), survivors) && !!await ownWindow(), 2100);
				Object.assign(trace, { closeReply: closed.text, afterRecovery: (await pages()).length, exactSurvivors });
				check(action, { call: combine(...calls), effect: exactSurvivors, expectedRefusal: exactSurvivors && !closed.isError,
					note: !exactSurvivors ? "pressing the visible Close did not leave the exact surviving tab IDs and URLs"
						: closed.isError ? "the visible Close press reported an error after the intended tab closed" : "" });
			} finally { stop(child); http.closeAllConnections?.(); await new Promise(resolve => http.close(resolve)); }
		},
		async menustrip() {
			const scratch = await form(tag("menu"));
			try {
				const w = scratch.win;
				if (!w || !(await find(w.id, "Untouched")).node) return skip("menustrip", "observer did not see the seeded MenuStrip fixture");
				const first = await find(w.id, "Fixture", call);
				if (!first.node?.ref) return discoveryFailure("menustrip", first.reply, "server did not discover the MenuStrip item");
				const open = await call("element_press", { ref: first.node.ref });
				const second = await find(w.id, "Mark fixture", call);
				if (!second.node?.ref) return discoveryFailure("menustrip", combine(first.reply, open, second.reply), "server did not discover the expanded MenuStrip item");
				const press = await call("element_press", { ref: second.node.ref });
				const marked = await wait(async () => (await find(w.id, "Menu selected")).node, 1200);
				check("menustrip", { call: combine(first.reply, open, second.reply, press), effect: !!marked, note: press.text });
			} finally { stop(scratch.child); }
		},
		async stale_refs() {
			const name = tag("twins");
			const owner = await form(name);
			let sibling;
			try {
				const w = owner.win;
				if (!w || !(await find(w.id, "Change patch")).node) return skip("stale_refs", "observer did not find the first scratch button");
				const { node, reply } = await find(w.id, "Change patch", call);
				if (!node?.ref) return discoveryFailure("stale_refs", reply, "server did not discover the first scratch button");
				sibling = await form(name, ["-WatchClicks"]);
				if (!sibling.win) return skip("stale_refs", "same-title sibling did not appear");
				stop(owner.child);
				if (!await wait(async () => !(await windows()).some(x => x.id === w.id))) return skip("stale_refs", "original scratch window did not close");
				const before = image(await screenshot(sibling.win.id));
				if (!before || isUniform(before) || !(await find(sibling.win.id, "Sibling clicks: 0")).node) return skip("stale_refs", "observer could not verify the seeded sibling state");
				const stale = await call("element_press", { ref: node.ref });
				const after = image(await screenshot(sibling.win.id));
				const untouched = equalPixels(before, after) && !!(await find(sibling.win.id, "Sibling clicks: 0")).node;
				const refused = stale.isError && /^(?:StaleRef|WindowNotFound|AxFailed:.*(?:no longer|unavailable|not available|cannot establish the native window hosting this UIA element))\b/i.test(stale.text);
				check("stale_refs", { call: combine(reply, stale), effect: !!untouched && refused, expectedRefusal: !!untouched && refused, note: `sibling unchanged=${!!untouched}; ${stale.text}` });
			} finally { stop(owner.child); stop(sibling?.child); }
		},
		async clipboard() {
			if (!isolatedClipboard) return skip("clipboard", "shared Windows clipboard left untouched; a dedicated isolated session is required");
			const get = (...args) => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-File", clipboardPath, ...args], { encoding: "utf8", windowsHide: true }));
			const before = get();
			if (before.formats !== 0 || get().sequence !== before.sequence) return skip("clipboard", "the clipboard contains formats the harness cannot restore or changed during setup");
			const text = tag("clipboard");
			let write, written, read, observed, restored;
			try {
				write = await call("clipboard_write", { text });
				written = get("-Marker", text);
				read = await call("clipboard_read", {});
				observed = await ob.call("clipboard_read", {});
			} finally {
				written ??= get("-Marker", text);
				if (written.ownsMarker && written.sequence !== before.sequence)
					restored = get("-Marker", text, "-ExpectedSequence", String(written.sequence));
			}
			const empty = restored?.restored && get().formats === 0;
			check("clipboard", { call: combine(write, read), effect: !!empty && read.text === text && observed.text === text,
				note: empty ? "clipboard round-trip did not match" : "ownership changed or restore failed; newer data was left untouched" });
		},
		async ax_frames() {
			const scratch = await form(tag("axcost"));
			try {
				if (!scratch.win) return skip("ax_frames", "dense WinForms fixture did not appear");
				const target = scratch.win.id;
				const options = { target, all: true, maxNodes: 2000 };
				const observed = await ob.call("ax_tree", options);
				const plain = await call("ax_tree", options);
				const framed = await call("ax_tree", { ...options, format: "frames" });
				const row = /^\s*-\s+(checkbox) "Calibration row (\d+) with a unique detailed label/;
				const expected = seededAxRows(observed.text.split("\n"));
				const pages = images(framed);
				const decodedRows = readAxRows(pages.map(readAxFrame));
				const plainMatches = sameAxRows(expected, seededAxRows(plain.text.split("\n")));
				const framesMatch = sameAxRows(expected, seededAxRows(pages.length ? decodedRows.map(row => row.content) : framed.text.split("\n")));
				const matches = new Map(decodedRows.flatMap(decoded => {
					const match = row.exec(decoded.content);
					return decoded.ref && match && expected?.has(match[2])
						? [[match[2], { role: match[1], ref: decoded.ref, title: seededTitle(match[2]) }]] : [];
				}));
				const recalled = matches.size;
				const candidates = [...matches.values()];
				const sample = candidates.filter((_, i) => i % Math.ceil(candidates.length / 8) === 0);
				const lookup = { resolved: 0, lookupError: 0, mismatch: 0 };
				for (const expected of sample) {
					const reply = await call("ax_element", { ref: expected.ref });
					lookup[classifyAxLookup(reply, parse(reply)?.node, expected)]++;
				}
				detail("ax_frames", { pages: pages.length, textTokens: plain.tokens, frameTokens: framed.tokens, ratio: plain.tokens ? framed.tokens / plain.tokens : null,
					refs: expected?.size ?? 0, recalled, recall: pages.length && expected?.size ? recalled / expected.size : null, plainMatches, framesMatch,
					resolvedSample: lookup.resolved, lookupErrors: lookup.lookupError, mismatches: lookup.mismatch, sampleSize: sample.length });
				check("ax_frames", { call: combine(plain, framed), effect: plainMatches && framesMatch && (pages.length
					? recalled === expected.size && lookup.resolved === sample.length : /returned text/.test(framed.text)) });
			} finally { stop(scratch.child); }
		},
		async multi_monitor_dpi() {
			const expected = parse(await ob.call("list_displays")) ?? [];
			if (expected.length < 2) return skip("multi_monitor_dpi", "observer sees fewer than two displays");
			const options = { maxWidth: 640, maxHeight: 360 };
			const samples = [];
			const markerPresent = (img, { color, win, display }) => {
				if (!img) return false;
				const x = Math.floor((win.x - display.x + win.width / 2) * img.width / display.width);
				const y = Math.floor((win.y - display.y + win.height / 2) * img.height / display.height);
				if (x < 0 || y < 0 || x >= img.width || y >= img.height) return false;
				const at = (y * img.width + x) * 4;
				return color.every((component, channel) => Math.abs(component - img.rgba[at + channel]) < 8);
			};
			try {
				for (const [index, display] of expected.entries()) {
					const color = Buffer.from([(37 + index * 53) % 256, (211 + index * 97) % 256, (113 + index * 137) % 256]);
					const scratch = await form(tag("display"), ["-MarkerColor", `#${color.toString("hex")}`,
						"-Left", String(display.x + Math.round(display.width / 3)), "-Top", String(display.y + Math.round(display.height / 3))]);
					const marker = { ...scratch, color, display };
					samples.push(marker);
					if (!marker.win) return skip("multi_monitor_dpi", "display marker did not appear");
				}
				for (const marker of samples) {
					const seen = image(await screenshot(`display:${marker.display.id}`, options));
					if (!markerPresent(seen, marker)) return skip("multi_monitor_dpi", "observer did not see the distinct marker on its intended display");
				}
				const listing = await call("list_displays", {});
				const got = parse(listing) ?? [];
				const captures = [];
				const evidence = [];
				for (const marker of samples) {
					const d = marker.display;
					const g = got.find(g => g.id === d.id);
					const capture = await screenshot(`display:${d.id}`, options, call);
					captures.push(capture);
					const img = image(capture);
					const geometry = g && img && frame(capture) === dimensions(img) && img.width <= options.maxWidth && img.height <= options.maxHeight
						&& d.scale === g.scale && d.pixelWidth === g.pixelWidth && d.pixelHeight === g.pixelHeight && sign(d).every((v, j) => sign(g)[j] === v);
					evidence.push({ id: d.id, logical: sign(d), scale: d.scale, pixel: [d.pixelWidth, d.pixelHeight], frame: frame(capture),
						marker: marker.color.toString("hex"), markerSeen: markerPresent(img, marker), geometry: !!geometry });
				}
				detail("multi_monitor_dpi", evidence);
				check("multi_monitor_dpi", { call: combine(listing, ...captures), effect: evidence.every(d => d.markerSeen && d.geometry) });
			} finally { for (const marker of samples) stop(marker.child); }
		},
		async escape_gate() {
			if (!process.stdin.isTTY) return skip("escape_gate", "a human and an interactive terminal are required");
			const name = tag("escape");
			const keyLog = path.join(dir, `${name}.keys`);
			const scratch = await form(name, ["-KeyLog", keyLog]);
			try {
				const w = scratch.win;
				if (!w) return skip("escape_gate", "the scratch key observer did not appear");
				const patch = (await find(w.id, "Change patch")).node;
				if (!patch) return skip("escape_gate", "scratch patch not found");
				const reply = await import("node:readline/promises").then(async ({ createInterface }) => {
					const rl = createInterface({ input: process.stdin, output: process.stdout });
					try { return await rl.question("Press Enter to start a five-second key hold, then physically press Escape on the desktop: "); }
					finally { rl.close(); }
				});
				if (reply.trim()) return skip("escape_gate", "human cancelled the gate");
				await ob.call("raise_window", { id: w.id });
				if (!await foreground(w.id)) return skip("escape_gate", "scratch window could not get focus");
				console.log("Press Escape now in the scratch window.");
				const duration = 5;
				const held = await call("hold_keys", { target: w.id, keys: "shift", duration });
				const released = await wait(() => existsSync(keyLog) && earlyKeyRelease(readFileSync(keyLog, "utf8"), duration * 1000), 1000);
				const stopped = held.isError && /UserStopped/.test(held.text);
				check("escape_gate", { call: held, effect: !!released && stopped, expectedRefusal: !!released && stopped,
					note: `scratch observed key-down and early key-up=${!!released}; ${held.text}` });
			} finally { stop(scratch.child); }
		},
	};
	const desktopProbe = contention => form(tag(contention ? "foreground-contention" : "quiet-desktop"),
		contention ? ["-DesktopProbe", "-HoldForeground"] : ["-DesktopProbe"]);
	return { actions, ownedPids, desktopProbe, cleanup: () => { for (const child of children.values()) stop(child); } };
}
