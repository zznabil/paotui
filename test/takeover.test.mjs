// Exercise the built-in mode without a desktop or the user's settings.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(path.join(os.tmpdir(), "paotui-takeover-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CLAUDE_PLUGIN_DATA = path.join(dir, "paotui");
delete process.env.PAOTUI_TAKEOVER;
delete process.env.COMPUTER_TAKEOVER;
const { callTool, shutdown, useNative } = await import("../server/tools.mjs");

const activationRefused = "InputFailed: Windows refused to activate the exact target window 1; no input was sent";

async function withBrowser(test) {
	const state = { front: "2", clicks: 0, presses: 0, clickModes: [], typed: [], keys: [], pressAttempts: [], activations: [] };
	class Session {
		capabilities = { backend: "win32", takeover: true };
		screenState = {};
		get escapeStops() { return state.escapeStops ?? 0; }
		setRunDeadline() {}
		async close() {}
		async listWindows() {
			return [{ id: "1", pid: state.targetPid ?? 5, focused: state.front === "1" }, { id: "2", pid: 42, focused: state.front === "2" }];
		}
		async click(_target, _x, _y, opts) {
			state.clickModes.push(opts.takeover);
			const failure = opts.takeover && state.activationFailure?.();
			if (failure) throw new Error(failure);
			if (!opts.takeover && !state.backgroundClick)
				throw new Error(state.backgroundFailure ?? "BackgroundUnavailable: window 1 (Chrome_WidgetWin_1) drops background mouse_click events: Chromium requires input originating from the system input queue; no input was sent");
			state.clicks++;
			if (opts.takeover && !opts.returnFocus) state.front = "1";
		}
		async typeText(_target, value, opts) {
			const failure = state.typeFailure?.(value, opts);
			if (failure) throw new Error(failure);
			state.typed.push(value);
		}
		async keyChord(_target, keys) {
			state.keys.push(keys);
		}
		async axAttributes(ref) { return state.elements?.[ref]?.attributes ?? [["FrameworkId", "STRING(Chrome)"]]; }
		async axNode(ref) { return state.missingNode === ref ? null : state.elements?.[ref]; }
		async axParent(ref) { return state.elements?.[ref]?.parent; }
		async axPerform(ref, action) {
			state.pressAttempts.push([ref, action]);
			const target = state.pressTarget ?? "1";
			if (state.front !== target)
				throw new Error(`BackgroundUnavailable: window ${target} (Chrome_WidgetWin_1) can take foreground during UI Automation actions; no action was sent; use coordinate input instead`);
			const failure = state.pressFailure?.();
			if (failure) throw new Error(failure);
			state.presses++;
		}
		async raiseWindow(id) {
			if (id === "2" && state.blockRestore) throw new Error("could not restore previous focus");
			state.activations.push(id);
			const failure = state.raiseFailure?.(id);
			if (failure) throw new Error(failure);
			state.front = id;
			state.afterRaise?.(id);
		}
	}
	useNative({ DesktopSession: Session });
	try {
		await test(state);
	} finally {
		await shutdown(10);
	}
}

const invoke = (name, args) => callTool(name, args, {});

test("the default sends real coordinate input first and honours background-only calls", async () => {
	await withBrowser(async state => {
		const caps = JSON.parse((await invoke("capabilities", {})).content[0].text);
		assert.equal(caps.takeoverSetting, "prefer");
		assert.equal(caps.settingSources.takeover, "default");
		const args = { target: "1", x: 10, y: 10 };
		const clicked = await invoke("click", args);
		assert.match(clicked.content[0].text, /^click: sent/);
		assert.deepEqual([state.clicks, state.front, state.clickModes], [1, "2", [true]]);
		await assert.rejects(invoke("click", { ...args, takeover: false }), /This call selected background-only input/);
		assert.deepEqual([state.clicks, state.front, state.clickModes], [1, "2", [true, false]]);
	});
});

test("prefer tries background immediately after a pre-delivery activation refusal", async () => {
	await withBrowser(async state => {
		state.activationFailure = () => activationRefused;
		state.backgroundClick = true;
		const args = { target: "1", x: 10, y: 10 };
		const clicked = await invoke("click", args);
		assert.match(clicked.content[0].text, /ran in the background because Windows refused takeover/);
		assert.deepEqual([state.clicks, state.front, state.clickModes], [1, "2", [true, false]]);

		state.backgroundClick = false;
		state.backgroundFailure = "InputFailed: background input may have been sent";
		await assert.rejects(invoke("click", args), /background input may have been sent/);
		assert.deepEqual([state.clicks, state.front, state.clickModes], [1, "2", [true, false, true, false]]);

		state.activationFailure = () => "InputFailed: Windows refused to activate the exact target window 1; input may have been sent";
		await assert.rejects(invoke("click", args), /input may have been sent/);
		assert.deepEqual(state.clickModes, [true, false, true, false, true]);
	});
});

test("prefer retries foreground activation only after the background route proves unavailable", async t => {
	const setTimeout = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
		if (ms === 250 || ms === 750) {
			return setTimeout(callback, 0, ...args);
		}
		return setTimeout(callback, ms, ...args);
	});
	await withBrowser(async state => {
		let failed = 0;
		state.activationFailure = () => failed++ < 2 ? activationRefused : undefined;
		const args = { target: "1", x: 10, y: 10 };
		const r = await invoke("click", args);
		assert.match(r.content[0].text, /refused to bring the window forward 2 times; the retry worked/);
		assert.deepEqual([state.clicks, state.clickModes], [1, [true, false, true, true]]);

		state.activationFailure = () => activationRefused;
		state.clickModes.length = 0;
		await assert.rejects(invoke("click", args), /refused it 3 times in a row.*background route was also unavailable.*Ask the user to bring the target window to the foreground/);
		assert.deepEqual([state.clicks, state.clickModes], [1, [true, false, true, true]]);
	});
});

test("prefer uses supported background input when no foreground window can be restored", async () => {
	await withBrowser(async state => {
		state.front = undefined;
		state.activationFailure = () => "InputFailed: cannot save the current foreground window; no input was sent";
		state.backgroundClick = true;
		const args = { target: "1", x: 10, y: 10 };
		const clicked = await invoke("click", args);
		assert.match(clicked.content[0].text, /ran in the background because there was no previous foreground window/);
		assert.deepEqual([state.clicks, state.front, state.clickModes], [1, undefined, [true, false]]);

		state.backgroundClick = false;
		await assert.rejects(invoke("click", args), /no previous foreground window to restore; this action has no background route.*Ask the user/);
		await assert.rejects(invoke("click", { ...args, takeover: true }), /Try takeover: false if the app accepts background input/);
		const focused = await invoke("element_press", { ref: "e1" });
		assert.match(focused.content.map(part => part.text ?? "").join("\n"), /previous foreground window is unavailable; focus return cannot be verified/);
		assert.deepEqual([state.clicks, state.presses, state.front, state.clickModes], [1, 1, "1", [true, false, true, false, true]]);
	});
});

test("a preferred text send changes route without repeating earlier chunks or Tabs", async () => {
	await withBrowser(async state => {
		const modes = [];
		state.typeFailure = (value, opts) => {
			modes.push([value, opts.takeover]);
			return value === "price" && opts.takeover ? activationRefused : undefined;
		};
		const r = await invoke("type_text", { target: "1", text: "item\tprice" });
		assert.match(r.content[0].text, /used takeover for earlier steps, then finished in the background because Windows refused takeover/);
		assert.deepEqual([state.typed, state.keys], [["item", "price"], [["tab"]]]);
		assert.deepEqual(modes, [["item", true], ["price", true], ["price", false]]);
	});
});

test("mixed delivery reports a return to takeover without replaying background steps", async t => {
	const setTimeout = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => setTimeout(callback, ms === 250 ? 0 : ms, ...args));
	await withBrowser(async state => {
		state.typeFailure = (value, opts) => {
			if (value === "item" && opts.takeover) return activationRefused;
			if (value === "price" && !opts.takeover) return "BackgroundUnavailable: no background route; nothing was sent";
		};
		const r = await invoke("type_text", { target: "1", text: "item\tprice" });
		assert.match(r.content[0].text, /used takeover and background input, then finished in takeover/);
		assert.deepEqual([state.typed, state.keys], [["item", "price"], [["tab"]]]);
	});
});

test("a failed text chunk reports earlier input progress even if it sent nothing", async () => {
	await withBrowser(async state => {
		state.typeFailure = (value, opts) => value !== "price" ? undefined
			: opts.takeover ? activationRefused : "BackgroundUnavailable: no route to the field; nothing was sent";
		await assert.rejects(invoke("type_text", { target: "1", text: "item\tprice" }), error => {
			assert.match(error.message, /Partial delivery: 2 input step\(s\) completed.*do not repeat completed steps/);
			assert.doesNotMatch(error.message, /(?:nothing|no input) was sent/i);
			return true;
		});
		assert.deepEqual([state.typed, state.keys], [["item"], [["tab"]]]);
	});
});

test("the default takes over for a foreground-only AX press and hands focus back", async () => {
	await withBrowser(async state => {
		const pressed = await invoke("element_press", { ref: "e1" });
		assert.match(pressed.content.map(c => c.text).join("\n"), /^press sent on e1[\s\S]*ran in takeover.*focus was handed back/);
		assert.deepEqual([state.presses, state.front, state.clicks], [1, "2", 0]);
	});
});

test("#100 a guarded AX press retries refused activation and delivers exactly once", async t => {
	const setTimeout = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
		setTimeout(callback, ms === 250 || ms === 750 ? 0 : ms, ...args));
	await withBrowser(async state => {
		let refusals = 2;
		state.raiseFailure = id => id === "1" && refusals-- > 0
			? "InputFailed: Windows refused to raise window 1 (foreground lock)" : undefined;
		const pressed = await invoke("element_press", { ref: "e1" });
		assert.match(pressed.content.map(c => c.text ?? "").join("\n"), /retry worked/);
		assert.deepEqual([state.presses, state.front, state.activations], [1, "2", ["1", "1", "1", "2"]]);
	});
});

test("#100 a persistent AX foreground refusal stops after three activation attempts", async t => {
	const setTimeout = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
		setTimeout(callback, ms === 250 || ms === 750 ? 0 : ms, ...args));
	await withBrowser(async state => {
		state.raiseFailure = () => "InputFailed: Windows refused to raise window 1 (foreground lock)";
		await assert.rejects(invoke("element_press", { ref: "e1" }), /refused it 3 times in a row.*Foreground is currently held by id 2.*Ask the user/);
		assert.deepEqual([state.presses, state.front, state.activations], [0, "2", ["1", "1", "1"]]);
	});
});

test("#100 an uncertain AX delivery is never replayed", async () => {
	await withBrowser(async state => {
		state.pressFailure = () => {
			state.presses++;
			return "InputFailed: the action may have been sent";
		};
		await assert.rejects(invoke("element_press", { ref: "e1" }), /action may have been sent/);
		assert.deepEqual([state.presses, state.front, state.activations], [1, "2", ["1", "2"]]);
	});
});

test("#100 an AX guard naming another window does not retry activation", async () => {
	await withBrowser(async state => {
		state.afterRaise = id => { if (id === "1") state.pressTarget = "3"; };
		await assert.rejects(invoke("element_press", { ref: "e1" }), /Window 3 .*No action was sent/);
		assert.deepEqual([state.presses, state.front, state.activations], [0, "2", ["1", "2"]]);
	});
});

test("#100 a replaced HWND does not receive another activation or AX action", async t => {
	const setTimeout = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
		setTimeout(callback, ms === 250 ? 0 : ms, ...args));
	await withBrowser(async state => {
		state.raiseFailure = () => {
			state.targetPid = 6;
			return "InputFailed: Windows refused to raise window 1 (foreground lock)";
		};
		await assert.rejects(invoke("element_press", { ref: "e1" }), /no longer available; no input was sent/);
		assert.deepEqual([state.presses, state.front, state.activations], [0, "2", ["1"]]);
	});
});

test("#100 Escape during AX activation recovery stops further input", async () => {
	await withBrowser(async state => {
		state.raiseFailure = () => {
			state.escapeStops = 1;
			return "InputFailed: Windows refused to raise window 1 (foreground lock)";
		};
		await assert.rejects(invoke("element_press", { ref: "e1" }), /UserStopped: the user pressed Escape/);
		assert.deepEqual([state.presses, state.front, state.activations], [0, "2", ["1"]]);
	});
});

test("#100 an AX permission refusal does not trigger activation retries", async () => {
	await withBrowser(async state => {
		state.raiseFailure = () => "PermissionDenied: restricted target";
		await assert.rejects(invoke("element_press", { ref: "e1" }), /PermissionDenied: restricted target/);
		assert.deepEqual([state.presses, state.front, state.activations], [0, "2", ["1"]]);
	});
});

test("#91 takeover raises the separate popup, not its owner", async () => {
	await withBrowser(async state => {
		state.pressTarget = "2";
		state.front = "1";
		await invoke("element_press", { ref: "e1" });
		assert.deepEqual(state.activations, ["2", "1"]);
		assert.deepEqual([state.presses, state.front], [1, "1"]);

		state.front = "2";
		state.activations.length = 0;
		await invoke("element_press", { ref: "e1" });
		assert.deepEqual(state.activations, []);
		assert.deepEqual([state.presses, state.front], [2, "2"]);
	});
});

test("a guarded AX press reports the actual foreground when focus cannot be handed back", async () => {
	await withBrowser(async state => {
		state.blockRestore = true;
		const pressed = await invoke("element_press", { ref: "e1" });
		assert.match(pressed.content.map(c => c.text).join("\n"), /ran in takeover.*focus stayed on the target window \(pid 5\); it was not handed back/);
		assert.deepEqual([state.presses, state.front], [1, "1"]);
	});
});

const tabClose = (width, height, offscreen) => ({
	width, height, enabled: true, parent: { ref: "e9", role: "tab" },
	attributes: [["FrameworkId", "STRING(Chrome)"], ["ClassName", "STRING(TabCloseButton)"],
		["IsOffscreen", `BOOL(${offscreen})`], ["IsEnabled", "BOOL(true)"]],
});

const chromeTabStrip = {
	e9: { parent: { ref: "e10", role: "tabgroup" } },
	e10: { parent: { ref: "e11", role: "window" } },
	e11: { attributes: [["FrameworkId", "STRING(Win32)"], ["ClassName", "STRING(Chrome_WidgetWin_1)"],
		["NativeWindowHandle", "I4(1)"]] },
};

test("#20 hidden tab Close refuses without sending input or taking focus", async () => {
	await withBrowser(async state => {
		state.elements = { ...chromeTabStrip, e1: tabClose(0, 0, false), e2: tabClose(28, 0, false), e3: tabClose(28, 28, true) };
		for (const [args, cause] of [
			[{ ref: "e1" }, /has empty bounds/],
			[{ ref: "e2", action: "invoke" }, /has empty bounds/],
			[{ ref: "e2", action: "AXInvoke" }, /has empty bounds/],
			[{ ref: "e3", action: "AXPress" }, /is offscreen/],
			[{ ref: "e3", action: "press" }, /is offscreen/],
		]) {
			await assert.rejects(invoke("element_press", args), error => {
				assert.match(error.message, cause);
				assert.match(error.message, /no input was sent/);
				assert.match(error.message, /Select tab e9 with element_press.*"select".*Verify that tab is active.*ax_element \(children: true\).*press its visible Close button/);
				return true;
			});
		}
		assert.deepEqual([state.pressAttempts, state.clickModes, state.keys, state.front], [[], [], [], "2"]);
	});
});

test("#20 a signed window handle still proves native tab ownership", async () => {
	await withBrowser(async state => {
		state.front = "1";
		const attributes = chromeTabStrip.e11.attributes.map(([key, value]) =>
			[key, key === "NativeWindowHandle" ? "I4(-123)" : value]);
		state.elements = { ...chromeTabStrip, e1: tabClose(0, 28, false), e11: { attributes } };
		await assert.rejects(invoke("element_press", { ref: "e1" }), /has empty bounds; no input was sent/);
		assert.deepEqual(state.pressAttempts, []);
	});
});

test("#20 a visible tab Close and another Chromium Close control keep their AX actions", async () => {
	await withBrowser(async state => {
		state.front = "1";
		state.elements = {
			...chromeTabStrip,
			e1: tabClose(28, 28, false),
			e2: { title: "Close", width: 0, height: 0, attributes: [["FrameworkId", "STRING(Chrome)"], ["ClassName", "STRING(Button)"]] },
		};
		for (const ref of ["e1", "e2"]) await invoke("element_press", { ref });
		assert.deepEqual(state.pressAttempts, [["e1", "press"], ["e2", "press"]]);
	});
});

test("#20 matching Chromium page classes do not make a button a native tab Close", async () => {
	await withBrowser(async state => {
		state.front = "1";
		state.elements = {
			...chromeTabStrip,
			e1: { ...tabClose(1, 1, true), parent: { ref: "e12", role: "group" } },
			e2: { ...tabClose(1, 1, true), parent: { ref: "e13", role: "tab" } },
			e3: { ...tabClose(1, 1, true), parent: null },
			e13: { parent: { ref: "e14", role: "tabgroup" } },
			e14: { parent: { ref: "e15", role: "textarea", nativeRole: "Document" } },
			e15: { parent: { ref: "e11", role: "window" } },
		};
		for (const ref of ["e1", "e2", "e3"]) await invoke("element_press", { ref });
		assert.deepEqual(state.pressAttempts, [["e1", "press"], ["e2", "press"], ["e3", "press"]]);
	});
});

test("#20 takeover rechecks the tab Close before a second attempt", async () => {
	for (const [change, error] of [
		[button => { button.width = 0; }, /has empty bounds; no input was sent/],
		[button => { button.attributes[2][1] = "BOOL(true)"; }, /is offscreen; no input was sent/],
		[button => { button.parent = { ref: "e12", role: "tab" }; }, /^Error: StaleRef: e1 expired/],
	]) {
		await withBrowser(async state => {
			state.elements = { ...chromeTabStrip, e1: tabClose(28, 28, false), e12: chromeTabStrip.e9 };
			state.afterRaise = id => { if (id === "1") change(state.elements.e1); };
			await assert.rejects(invoke("element_press", { ref: "e1" }), error);
			assert.deepEqual([state.pressAttempts, state.presses, state.front], [[["e1", "press"]], 0, "2"]);
		});
	}
});

test("#20 a missing node is stale, but incomplete bounds alone do not refuse a press", async () => {
	await withBrowser(async state => {
		state.front = "1";
		state.elements = {
			...chromeTabStrip,
			e1: tabClose(28, 28, false),
			e2: tabClose(undefined, 0, false),
			e3: tabClose(28, -Infinity, false),
		};
		state.missingNode = "e1";
		await assert.rejects(invoke("element_press", { ref: "e1" }), /^Error: StaleRef: e1 expired/);
		for (const ref of ["e2", "e3"]) await invoke("element_press", { ref });
		assert.deepEqual(state.pressAttempts, [["e2", "press"], ["e3", "press"]]);
	});
});

test("#20 a vanished Close candidate cannot fall through to an ordinary press", async () => {
	await withBrowser(async state => {
		state.front = "1";
		state.elements = { e1: { ...tabClose(0, 0, false), parent: null } };
		state.missingNode = "e1";
		await assert.rejects(invoke("element_press", { ref: "e1" }), /^Error: StaleRef: e1 expired/);
		assert.deepEqual(state.pressAttempts, []);
	});
});
