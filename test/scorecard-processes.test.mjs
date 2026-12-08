import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { webviewWindows } from "./live-webview-windows.mjs";
import { waitForOwnedForeground, withOwnedJobWindow } from "./owned-window-foreground.mjs";
import { preparePickerProfile, trackOwnedCaptureProcesses } from "./scorecard-processes.mjs";

test("a picker gets an owned Desktop before launch without replacing the parent profile", t => {
	const scratch = mkdtempSync(join(tmpdir(), "scorecard-picker-profile-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const inherited = process.env.USERPROFILE;
	const profile = preparePickerProfile(scratch);
	assert.equal(profile, join(scratch, "picker-home"));
	assert.ok(statSync(join(profile, "Desktop")).isDirectory());
	assert.equal(process.env.USERPROFILE, inherited);
});

test("picker profile preparation refuses a Desktop path that is a file", t => {
	const scratch = mkdtempSync(join(tmpdir(), "scorecard-picker-profile-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const profile = join(scratch, "picker-home"), desktop = join(profile, "Desktop");
	mkdirSync(profile);
	writeFileSync(desktop, "not a directory");
	assert.throws(() => preparePickerProfile(scratch), { code: "EEXIST" });
	assert.equal(readFileSync(desktop, "utf8"), "not a directory");
});

test("process inventory tracks an unmarked descendant and verifies both exits", { skip: process.platform !== "win32" }, () => {
	const source = new URL("./scorecard-processes.mjs", import.meta.url).href;
	const parent = `
		const { spawn } = require("node:child_process");
		const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "inherit"] });
		process.stdin.on("end", () => child.stdin.end()).resume();
		console.log(child.pid);
	`;
	const script = `
		import { once } from "node:events";
		import { spawn } from "node:child_process";
		import { startProcessInventory } from ${JSON.stringify(source)};
		const monitor = await startProcessInventory();
		const parent = spawn(process.execPath, ["-e", ${JSON.stringify(parent)}], { stdio: ["pipe", "pipe", "inherit"] });
		const exited = once(parent, "exit");
		try {
			const [output] = await once(parent.stdout, "data");
			const grandchild = Number(String(output).trim());
			const during = await monitor.snapshot();
			parent.stdin.end();
			await exited;
			const after = await monitor.snapshot();
			console.log(JSON.stringify({ root: process.pid, parent: parent.pid, grandchild, during, after }));
		} finally {
			parent.stdin.end();
			await monitor.stop();
		}
	`;
	const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script],
		{ encoding: "utf8", windowsHide: true, timeout: 20_000 }));
	assert.deepEqual(new Set(result.during.live.map(p => p.pid)), new Set([result.parent, result.grandchild]));
	assert.equal(result.during.live.every(p => !!p.started), true);
	assert.deepEqual(new Set(result.after.admissions), new Set([result.root, result.parent, result.grandchild]));
	assert.equal(result.after.active, 1);
	assert.equal(result.after.total, result.after.admissions.length);
	assert.deepEqual(result.after.live, []);
});

const prefix = "paotui-41-";
const host = { id: "100", pid: 101, started: "10001", title: `${prefix}composition`, x: 20, focused: false };
const holder = { id: "200", pid: 201, started: "20001", title: `${prefix}locked-cover`, focused: true };
const joining = { id: "300", pid: 301, started: "30001", title: `${prefix}joining`, focused: false };
const finalOnly = { id: "400", pid: 401, started: "40001", title: `${prefix}final-only`, focused: false };
const freshHost = { ...host, x: 40 };

async function registrationRace(t, after, { joiningOwned = true, holderStarted = holder.started } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "scorecard-registration-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const starts = join(dir, "starts");
	const first = [host, holder, joining];
	let observed = [host, holder], discoveryRead = false;
	let live = [host, holder, finalOnly];
	if (joiningOwned) live.push(joining);
	const windows = trackOwnedCaptureProcesses({
		async snapshot() {
			if (discoveryRead && observed === first) {
				await Promise.resolve();
				observed = after;
				live = live.map(p => p.pid === holder.pid ? { ...p, started: holderStarted } : p);
			}
			return { live };
		},
	}, starts, prefix, async () => {
		discoveryRead ||= observed === first;
		return observed;
	});
	await windows();
	observed = first;
	return { windows, pin: pid => join(starts, String(pid)) };
}

test("the journey dispatches once from fresh bounds when the exact foreground holder stays", async t => {
	const { windows, pin } = await registrationRace(t, [freshHost, holder, joining, finalOnly]);
	const sent = [];
	await withOwnedJobWindow(windows, host, holder, window => sent.push({ id: window.id, x: window.x }));
	assert.deepEqual(sent, [{ id: host.id, x: freshHost.x }]);
	assert.equal(readFileSync(pin(joining.pid), "utf8"), joining.started);
	assert.equal(existsSync(pin(finalOnly.pid)), false, "The final listing cannot admit even an owned process");
});

for (const [change, after, reason] of [
	["replacement HWND", [freshHost, { ...holder, id: "999" }], /Owned holder does not hold foreground/],
	["replacement PID", [freshHost, { ...holder, pid: finalOnly.pid }], /Owned holder does not hold foreground/],
	["replacement title", [freshHost, { ...holder, title: finalOnly.title }], /Owned holder does not hold foreground/],
	["unknown foreground", [freshHost, { ...holder, focused: false }], /Owned holder does not hold foreground/],
	["replacement target", [{ ...freshHost, id: "999" }, holder], /Owned window changed/],
]) {
	test(`the journey sends no input when registration reveals ${change}`, async t => {
		const { windows, pin } = await registrationRace(t, [...after, joining, finalOnly]);
		await assert.rejects(withOwnedJobWindow(windows, host, holder, () => assert.fail("Input reached dispatch")), reason);
		assert.equal(readFileSync(pin(joining.pid), "utf8"), joining.started);
		assert.equal(existsSync(pin(finalOnly.pid)), false);
	});
}

test("the journey refuses a changed process start during registration without replacing its pin", async t => {
	const { windows, pin } = await registrationRace(t, [freshHost, holder, joining], { holderStarted: "20002" });
	await assert.rejects(withOwnedJobWindow(windows, host, holder, () => assert.fail("Input reached dispatch")), /Owned foreground process changed/);
	assert.equal(readFileSync(pin(holder.pid), "utf8"), holder.started);
});

test("scorecard handoff uses the fresh foreground even when the pending process is not admitted", async t => {
	const { windows, pin } = await registrationRace(t, [freshHost, { ...holder, focused: false }, { ...finalOnly, focused: true }],
		{ joiningOwned: false });
	const child = { pid: holder.pid, exitCode: null, signalCode: null };
	await assert.rejects(waitForOwnedForeground(child, holder, windows, 0, { manual: false }), /does not hold foreground/);
	assert.equal(existsSync(pin(joining.pid)), false);
	assert.equal(existsSync(pin(finalOnly.pid)), false);
});

function webviewHarness(t, snapshot, listWindows, io = {}) {
	const dir = mkdtempSync(join(tmpdir(), "owned-webview-windows-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const starts = join(dir, "starts");
	const windows = trackOwnedCaptureProcesses({ snapshot }, starts, prefix, listWindows);
	return { ...webviewWindows(windows, starts, io), pin: pid => join(starts, String(pid)) };
}

for (const [scenario, fixture, title, takeover, change] of [
	["moved Save As", host, "Save", undefined, { x: 140 }],
	["resized Save As", host, "Save", undefined, { width: 400, height: 250 }],
	["stable Save As", host, "Save"],
	["stable locked cover", holder, "Cover clicks 0", true],
]) {
	test(`the journey handles coordinate input for ${scenario}`, async t => {
		const win = { ...fixture, x: 100, y: 200, width: 300, height: 200, focused: true };
		const discovery = [win, joining];
		let list = [win], seenJoining = false;
		const sent = [];
		const { identify, coordinateClick, pin } = webviewHarness(t, async () => {
			if (seenJoining && list === discovery) {
				await Promise.resolve();
				list = [{ ...win, ...change }, joining];
			}
			return { live: [win, joining] };
		}, async () => {
			seenJoining ||= list === discovery;
			return list;
		}, {
			node: async () => ({ x: 180, y: 230, width: 20, height: 20 }),
			rootAt: () => win.id,
			call: async (name, args) => {
				if (name === "ax_element_at") {
					list = discovery;
					return { error: false, text: JSON.stringify({ title }) };
				}
				sent.push({ name, ...args });
			},
		});
		const target = await identify(win);
		const click = coordinateClick(target, title, takeover);
		if (change) await assert.rejects(click, /Window geometry changed before coordinate input/);
		else await click;
		assert.deepEqual(sent, change ? [] : [{ name: "click", target: win.id, x: 90, y: 40, frame: "window", takeover }]);
		assert.equal(readFileSync(pin(joining.pid), "utf8"), joining.started);
	});
}

test("an expected picker first seen in the final list is admitted on the next discovery", async t => {
	const { started, ...picker } = finalOnly;
	const app = { ...host, pid: picker.pid, started, child: { exitCode: null, signalCode: null } };
	let reads = 0;
	const { identify, pin } = webviewHarness(t, async () => ({ live: [joining, finalOnly] }), async () => {
		switch (++reads) {
			case 1: return [joining];
			case 3: assert.equal(existsSync(pin(picker.pid)), false, "The final-only observation must not create a pin"); break;
			case 4: assert.equal(readFileSync(pin(picker.pid), "utf8"), started); break;
		}
		return [joining, picker];
	});
	assert.deepEqual(await identify(app, picker.title), finalOnly);
});

test("the journey does not identify a matching fixture outside the job", async t => {
	const child = { exitCode: null, signalCode: null };
	let reads = 0;
	const { identify, pin } = webviewHarness(t, async () => ({ live: [joining] }), async () => {
		if (++reads === 2) child.exitCode = 1;
		return [finalOnly];
	});
	await assert.rejects(identify({ ...finalOnly, child }), /Fixture .* exited/);
	assert.equal(existsSync(pin(finalOnly.pid)), false);
});

test("picker error discovery requires the host process start pin", async t => {
	const { started, ...w } = finalOnly;
	const error = { ...w, focused: true };
	const fixture = { ...host, pid: error.pid, started };
	const dialog = { ...holder, pid: error.pid, focused: false };
	const { pickerError } = webviewHarness(t, async () => ({ live: [finalOnly] }), async () => [fixture, dialog, error]);
	assert.deepEqual(await pickerError(fixture, dialog), { ...error, started });
	await assert.rejects(pickerError({ ...fixture, started: host.started }, dialog), /Owned process start changed/);
});

test("identifying an expected fixture propagates non-missing pin errors", async t => {
	const child = { exitCode: null, signalCode: null };
	let reads = 0;
	const { identify, pin } = webviewHarness(t, async () => ({ live: [finalOnly] }), async () => {
		if (++reads === 2) {
			const file = pin(finalOnly.pid);
			rmSync(file);
			mkdirSync(file);
			child.exitCode = 1;
		}
		return [finalOnly];
	});
	await assert.rejects(identify({ ...finalOnly, child }), { code: "EISDIR" });
});

for (const [change, liveAfter] of [
	["loses job membership", []],
	["reuses the PID with a different start", [{ ...host, started: "10002" }]],
]) {
	test(`pinned discovery and immediate reads reject a fixture that ${change}`, async t => {
		const dialog = { ...host, id: "11", title: `${host.title} Save As` };
		const error = { ...host, id: "12", title: "Invalid filename", focused: true };
		let live = [host];
		const reads = [];
		const { identify, pickerError, read, pin } = webviewHarness(t, async () => ({ live }), async () => [host, dialog, error], {
			call: async (name, args) => reads.push({ name, ...args }),
		});
		const pinnedDialog = await identify(host, dialog.title);
		const pinnedError = await pickerError(host, pinnedDialog);
		live = liveAfter;

		await assert.rejects(identify(host, dialog.title), /Owned process changed/);
		await assert.rejects(pickerError(host, pinnedDialog), /Owned process changed/);
		await assert.rejects(read(pinnedError, "ax_tree", { maxNodes: 32 }), /Owned process changed/);
		assert.deepEqual(reads, []);
		assert.equal(readFileSync(pin(host.pid), "utf8"), host.started);
	});
}

test("a valid pinned fixture uses the fresh listing for discovery and reads", async t => {
	let current = host, afterProbe = host;
	const reads = [];
	const { identify, read } = webviewHarness(t, async () => {
		await Promise.resolve();
		current = afterProbe;
		return { live: [host] };
	}, async () => [current], {
		call: async (name, args) => reads.push({ name, ...args }),
	});
	await identify(host);
	afterProbe = freshHost;
	const fixture = await identify(host);
	assert.deepEqual(fixture, freshHost);
	await read(fixture, "ax_tree", { maxNodes: 120 });
	afterProbe = { ...freshHost, id: "999" };
	await assert.rejects(read(fixture, "ax_tree", { maxNodes: 120 }), /Owned window changed/);
	assert.deepEqual(reads, [{ name: "ax_tree", target: host.id, maxNodes: 120 }]);
});

for (const lost of [true, false]) {
	test(`the journey ${lost ? "refuses AX after job membership is lost in" : "reads the exact window after"} the Win32 hit probe`, async t => {
		let live = [host], probed = false;
		const reads = [];
		const { identify, hit } = webviewHarness(t, async () => ({ live }), async () => [host], {
			rootAt: (x, y) => {
				assert.deepEqual([x, y], [90, 40]);
				probed = true;
				if (lost) live = [];
				return host.id;
			},
			call: async (name, args) => {
				reads.push({ name, ...args });
				return { error: false, text: JSON.stringify({ title: "Save" }) };
			},
		});
		const picker = await identify(host);
		const result = hit(picker, { x: 80, y: 30, width: 20, height: 20 });
		if (lost) await assert.rejects(result, /Owned process changed/);
		else assert.deepEqual(await result, { title: "Save" });
		assert.equal(probed, true);
		assert.deepEqual(reads, lost ? [] : [{ name: "ax_element_at", target: picker.id, x: 90, y: 40 }]);
	});
}

for (const [change, reason] of [
	["physical root", /A pointer sample does not hit the exact cover/],
	["host bounds", /Window geometry changed before coordinate input/],
	["cover bounds", /Window geometry changed before coordinate input/],
	["foreground holder", /Owned holder does not hold foreground/],
	[undefined, undefined],
]) {
	test(`the journey ${change ? `refuses changed ${change} during final occlusion validation` : "dispatches immediately after valid final occlusion"}`, async t => {
		const main = { ...host, x: 0, y: 0, width: 500, height: 500, focused: true };
		const cover = { ...holder, x: 10, y: 10, width: 120, height: 100, focused: false };
		const target = { ref: "e12", x: 30, y: 30, width: 40, height: 25 };
		const stable = [main, cover];
		let physicalRoot = cover.id, coverRead = false, list = stable;
		const sent = [];
		const clicked = { error: false, text: "Pointer verification failed: no checked pointer point" };
		const { coveredClick } = webviewHarness(t, async () => {
			if (coverRead) {
				await Promise.resolve();
				if (change === "physical root") physicalRoot = "999";
				if (change === "host bounds") list = [{ ...main, width: 600 }, cover];
				if (change === "cover bounds") list = [main, { ...cover, x: 15 }];
				if (change === "foreground holder") list = [{ ...main, focused: false }, cover];
			}
			return { live: stable };
		}, async () => list, {
			node: async () => target,
			rootAt: () => physicalRoot,
			requireOcclusion: (_host, expectedCover) => {
				assert.equal(physicalRoot, expectedCover.id, "A pointer sample does not hit the exact cover");
				// If any later await precedes input, it lands on this replacement instead.
				queueMicrotask(() => { physicalRoot = "999"; });
			},
			call: async (name, args) => {
				if (name === "ax_element_at") {
					coverRead = true;
					return { error: false, text: JSON.stringify({ title: "Cover clicks 0" }) };
				}
				sent.push({ name, ...args, physicalRoot });
				return clicked;
			},
		});
		const result = coveredClick(main, cover, "OS covered target");
		if (change) await assert.rejects(result, reason);
		else assert.equal(await result, clicked);
		assert.deepEqual(sent, change ? [] : [{ name: "element_click", ref: target.ref, physicalRoot: cover.id }]);
	});
}
