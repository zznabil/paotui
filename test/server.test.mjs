// Server-layer behaviour against a stand-in addon: no native code, no desktop.
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { beforeEach, test } from "node:test";
import zlib from "node:zlib";
import { decodePng, encodePng } from "../server/blank.mjs";
import { tidyNativeError } from "../server/mcp.mjs";
import { win32Values } from "../server/win32-value.mjs";
import { describeWindowMiss } from "../server/windows.mjs";

process.env.PAOTUI_CALL_TIMEOUT_MS = "2000";
process.env.PAOTUI_AX_TIMEOUT_MS = "150";
process.env.PAOTUI_SLOW_FIND_MS = "60";
process.env.PAOTUI_TAKEOVER = "fallback";
const { callTool, cancelRequest, shutdown, useNative } = await import("../server/tools.mjs");

const never = () => new Promise(() => {});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const deferred = () => {
	let resolve;
	const promise = new Promise(done => { resolve = done; });
	return { promise, resolve };
};

/** What the fake sessions do; each test overrides the methods it needs. */
let impl;
let sessions;
let log;
class FakeSession {
	constructor(options = {}) {
		sessions.push(this);
		this.closed = false;
		this.audit = options.advisoryVerification === false;
		return new Proxy(this, {
			get(target, key) {
				if (key in target) return target[key];
				if (target.audit && key === "capture") return async () => { throw new Error("CaptureFailed: stand-in audit unavailable"); };
				if (typeof key !== "string" || key === "then") return undefined;
				return async (...args) => {
					log.push([key, ...args]);
					if (!impl[key]) throw new Error(`fake has no ${key}`);
					return impl[key](...args);
				};
			},
		});
	}
	capabilities = { backend: "win32", takeover: true };
	screenState = {};
	escapeStops = 0;
	ready = undefined;
	kill = undefined;
	verificationWarnings = [];
	setRunDeadline() {}
	cancel() {}
	close() {
		this.closed = true;
		return impl.close ? impl.close() : Promise.resolve();
	}
}
const fakeNative = { DesktopSession: FakeSession, readImageFromClipboard: () => impl.readImageFromClipboard() };
useNative(fakeNative);

let nextId = 0;
const start = (name, args = {}, requestId = ++nextId) => callTool(name, args, { requestId });
const textOf = r => r.content.filter(c => c.type === "text").map(c => c.text).join("\n");
const run = async (name, args) => textOf(await start(name, args));
const called = name => log.filter(c => c[0] === name);

beforeEach(async () => {
	await shutdown(10);
	impl = { listWindows: async () => [], axAttributes: async () => [] };
	sessions = [];
	log = [];
});

test("a probe without takeover support refuses desktop reads", async () => {
	class UnsupportedSession extends FakeSession {
		capabilities = { backend: "win32" };
	}
	useNative({ ...fakeNative, DesktopSession: UnsupportedSession });
	try {
		await assert.rejects(start("list_windows"), /^Error: Unsupported desktop addon: paotui requires Windows takeover support\./);
	} finally {
		useNative(fakeNative);
	}
});

const noInput = "no input was sent";
const unreadableTarget = "the target may run elevated, as another user or service, or as a protected or restricted process, and Windows would silently discard input it cannot deliver, so no input was sent. Run omp at the target's integrity level and user, or use an accessibility action the app exposes instead";
const integrityFailures = [
	["cannot read process 27's integrity token", noInput],
	["cannot inspect process 27's integrity level", noInput],
	["cannot read process 27's integrity token (OpenProcessToken: Access is denied. (os error 5))", unreadableTarget],
	["cannot inspect process 27's integrity level (OpenProcess: Access is denied. (os error 5))", unreadableTarget],
];

test("#27 a window integrity query failure suggests one focused AX attempt and does not retry input", async () => {
	for (const [failure, nativeHint] of integrityFailures) {
		const diagnostic = `PermissionDenied: window 7 cannot receive synthetic input: ${failure}`;
		const refusal = `${diagnostic}; ${nativeHint}`;
		impl.keyChord = async () => { throw new Error(refusal); };
		await assert.rejects(start("press_keys", { target: "7", keys: "7" }), error => {
			assert.equal(error.message, refusal);
			const reply = tidyNativeError(error.message);
			assert.equal(reply.split("\n")[0], `${diagnostic}; ${noInput}`);
			assert.doesNotMatch(reply, /run omp/i);
			assert.match(reply, /AppContainer.*Before any retry, read the current state with ax_find or ax_tree/);
			assert.match(reply, /element_focus \(which can bring the window to the front\), then try element_press once and verify the result with AX/);
			assert.match(reply, /If that attempt is refused .* ask the user to perform the action manually/);
			assert.match(reply, /Takeover uses the same integrity check/);
			return true;
		});
	}
	assert.equal(called("keyChord").length, integrityFailures.length);
	assert.equal(called("axPerform").length, 0);
});

test("#27 a refused AX button press advises readback and manual action without another press", async () => {
	for (const [failure, nativeHint] of integrityFailures) {
		const diagnostic = `PermissionDenied: button 7 cannot receive synthetic input: ${failure}`;
		const refusal = `${diagnostic}; ${nativeHint}`;
		impl.axPerform = async () => { throw new Error(refusal); };
		await assert.rejects(start("element_press", { ref: "e7" }), error => {
			assert.equal(error.message, refusal);
			const reply = tidyNativeError(error.message);
			assert.equal(reply.split("\n")[0], `${diagnostic}; ${noInput}`);
			assert.match(reply, /AppContainer.*ax_find or ax_tree.*took effect.*ask the user.*manually/);
			assert.doesNotMatch(reply, /element_focus|element_press|run omp/i);
			return true;
		});
	}
	assert.equal(called("axPerform").length, integrityFailures.length);
});

test("#27 a confirmed higher-integrity refusal does not get unreadable-token recovery", () => {
	const refusal = "PermissionDenied: window 7 cannot receive synthetic input: process 27 runs at high integrity, above this process's medium integrity, so Windows UIPI discards input sent to it; run omp at the same integrity level to drive it";
	assert.equal(tidyNativeError(refusal), refusal);
});

test("#27 unreadable integrity preserves new-window, completed-step and focus-return notes", () => {
	const reason = "cannot read process 27's integrity token (OpenProcessToken: Access is denied. (os error 5))";
	const opened = ' (a new window opened meanwhile: id 2 "All done" (Example, pid 27); the action may have taken effect, so inspect before retrying)';
	const focus = "\nelement_press ran in takeover because the accessibility action requires the foreground; focus was handed back to the app that was in front before";
	const partial = "\nPartial delivery: 1 input step(s) completed. Inspect the target before retrying; do not repeat completed steps.";
	const failedStep = "the failed step sent nothing";
	for (const [target, hint, delivery, notes] of [
		["window", unreadableTarget, noInput, opened],
		["button", noInput, noInput, focus],
		["window", unreadableTarget.replace(noInput, failedStep), failedStep, partial + focus],
	]) {
		const diagnostic = `PermissionDenied: ${target} 7 cannot receive synthetic input: ${reason}`;
		const reply = tidyNativeError(`${diagnostic}; ${hint}${notes}`);
		assert.ok(reply.startsWith(`${diagnostic}; ${delivery}${notes}\n`), reply);
		assert.match(reply, /AppContainer.*ax_find or ax_tree/);
		assert.doesNotMatch(reply, /run omp/i);
	}
});

test("a dismissed popup without a native host does not retry the AX press", async () => {
	const refusal = "AxFailed: cannot establish the native window hosting this UIA element";
	impl.axPerform = async () => { throw new Error(refusal); };
	await assert.rejects(start("element_press", { ref: "e7" }), { message: refusal });
	assert.deepEqual(called("axPerform"), [["axPerform", "e7", "press"]]);
	assert.deepEqual(called("raiseWindow"), []);
});

test("#39 a guarded AX press takes over in fallback and restores focus", async () => {
	let front = "2";
	let presses = 0;
	impl.listWindows = async () => [{ id: "1", pid: 5, focused: front === "1" }, { id: "2", pid: 42, focused: front === "2" }];
	impl.raiseWindow = async id => { front = id; };
	impl.axPerform = async () => {
		if (front !== "1")
			throw new Error("BackgroundUnavailable: window 1 (Chrome_WidgetWin_1) can take foreground during UI Automation actions; no action was sent; use coordinate input instead");
		presses++;
	};
	assert.match(await run("element_press", { ref: "e1" }), /^press sent on e1[\s\S]*element_press ran in takeover.*focus was handed back/);
	assert.deepEqual([presses, front], [1, "2"]);
	assert.equal(called("axPerform").length, 2);
	assert.equal(called("axClick").length, 0);

	impl.axNode = async () => ({ role: "button" });
	impl.axClick = async () => { throw new Error("InputFailed: centre is occluded or outside the exact target"); };
	assert.match(await run("element_click", { ref: "e1" }), /element was pressed through accessibility/);
	assert.deepEqual([presses, front], [2, "2"]);
	assert.equal(called("axPerform").length, 4);
});

test("#39 a guarded value write and menu command take over in fallback", async () => {
	const guard = "BackgroundUnavailable: window 1 (HwndWrapper[Scratch.exe;;fixture]) can take foreground during UI Automation actions; no action was sent; use coordinate input instead";
	let front = "2";
	let value = "old";
	let opened = false;
	impl.listWindows = async () => [{ id: "1", pid: 5, focused: front === "1" }, { id: "2", pid: 42, focused: front === "2" }];
	impl.raiseWindow = async id => { front = id; };
	impl.axSetValue = async (_ref, text) => {
		if (front !== "1") throw new Error(guard);
		value = text;
	};
	impl.menuSelect = async () => {
		if (front !== "1") throw new Error(guard);
		opened = true;
	};
	assert.match(await run("element_set_value", { ref: "e1", value: "new" }), /^value set on e1[\s\S]*element_set_value ran in takeover.*focus was handed back/);
	assert.deepEqual([value, front], ["new", "2"]);
	assert.match(await run("menu_select", { target: "1", path: ["File", "Properties"] }), /^selected File > Properties[\s\S]*menu_select ran in takeover.*focus was handed back/);
	assert.deepEqual([opened, front], [true, "2"]);
});

test("#39 guarded element keystrokes and typing can take over, but not with takeover: false", async () => {
	const guard = "BackgroundUnavailable: window 1 (Chrome_WidgetWin_1) can take foreground during UI Automation actions; no action was sent; use coordinate input instead";
	impl.listWindows = async () => [{ id: "1", pid: 5 }, { id: "2", pid: 42, focused: true }];
	for (const [tool, method, args] of [
		["element_type", "axType", { ref: "e1", text: "Sample" }],
		["element_press_keys", "axKeyChord", { ref: "e1", keys: "enter" }],
	]) {
		const delivered = [];
		impl[method] = async (_ref, data, opts) => {
			if (!opts.takeover) throw new Error(guard);
			delivered.push(data);
			return { focusReturn: { handedBack: true } };
		};
		await assert.rejects(start(tool, { ...args, takeover: false }), /must be in the foreground.*No action was sent/);
		assert.deepEqual(delivered, []);
		assert.match(await run(tool, args), /ran in takeover.*focus was handed back/);
		assert.deepEqual(delivered, [args.text ?? ["enter"]]);
	}
});

test("#39 the target becoming foreground during a refusal permits one retry", async () => {
	impl.listWindows = async () => [{ id: "1", title: "Scratch", focused: true }];
	impl.axSetValue = async () => {
		throw new Error("BackgroundUnavailable: window 1 (Chrome_WidgetWin_1) can take foreground during UI Automation actions; no action was sent; use coordinate input instead");
	};
	await assert.rejects(start("element_set_value", { ref: "e1", value: "new" }), { message:
		"BackgroundUnavailable: Window 1 (Chrome_WidgetWin_1) must be in the foreground for this UI Automation action. No action was sent. The target is now in the foreground. Retry this action once.",
	});
});

const webButton = { ref: "e1", role: "button", enabled: true, x: 140, y: 90, width: 80, height: 32 };
const webWindow = { id: "1", pid: 51, x: 100, y: 50, width: 400, height: 200 };
const coverWindow = { id: "2", pid: 52, title: "Cover", app: "Notepad" };
const webAttributes = [["FrameworkId", "STRING(Chrome)"], ["IsEnabled", "BOOL(true)"]];

async function chromiumClickFixture(initialFront = "2") {
	let front = initialFront;
	impl.listWindows = async () => [webWindow, coverWindow, { id: "3", pid: 53 }].map(w => ({ ...w, focused: w.id === front }));
	impl.axQuery = async () => [webButton, { ref: "e2", role: "button", title: "Native button" }];
	await run("ax_find", { target: "1", role: "button" });
	impl.axAttributes = async ref => ref === "e1" ? webAttributes : [["FrameworkId", "STRING(WinForm)"]];
	impl.axNode = async () => webButton;
	impl.capture = async () => ({ target: "1", coordinateWidth: 200, coordinateHeight: 100 });
	impl.raiseWindow = async id => { front = id; };
	impl.axParent = async ref => ref === "e4" ? webButton : null;
	impl.axElementAt = async (_scope, x) => {
		assert.equal(front, "1", "hit-testing must follow activation");
		return x === 150 ? { ref: "e4", role: "statictext", actions: ["scrollintoview"] } : { ref: "e3", role: "button" };
	};
	impl.click = async () => undefined;
	impl.axClick = async () => undefined;
}

test("#46 Chromium takeover clicks a checked descendant away from the covered centre and restores focus", async () => {
	await chromiumClickFixture();
	const web = await run("element_click", { ref: "e1", button: "right", modifiers: ["shift"] });
	assert.match(web, /ran in takeover because window 1's Chromium element requires system pointer input; focus was handed back/);
	assert.deepEqual(called("axElementAt"), [["axElementAt", "1", 180, 106], ["axElementAt", "1", 150, 106], ["axElementAt", "1", 150, 106]]);
	assert.deepEqual(called("click"), [["click", "1", 25, 28, { button: "right", modifiers: ["shift"], takeover: true, returnFocus: true }]]);
	assert.deepEqual(called("raiseWindow"), [["raiseWindow", "1"], ["raiseWindow", "2"]]);
	const native = await run("element_click", { ref: "e2" });
	assert.match(native, /^element_click: sent\nVerify the effect/);
	assert.deepEqual(called("axClick"), [["axClick", "e2", {}]]);
	assert.equal(called("axPerform").length, 0);
});

for (const enabled of [true, false]) {
	test(`#46 Chromium clicks the row away from its ${enabled ? "enabled" : "disabled"} child button`, async () => {
		await chromiumClickFixture("1");
		const row = { ...webButton, role: "listitem" };
		const child = { ref: "e3", role: "button", enabled, actions: enabled ? ["press", "invoke", "scrollintoview"] : [] };
		const childText = { ref: "e5", role: "statictext", actions: [] };
		let fullyCovered = false;
		const counts = { row: 0, childPointerDown: 0 };
		impl.axNode = async () => row;
		impl.axParent = async ref => ref === childText.ref ? child : ref === child.ref ? row : null;
		impl.axElementAt = async (_scope, x) => fullyCovered || x >= 174 ? (enabled ? child : childText) : row;
		impl.click = async (_target, x) => {
			if (fullyCovered || x * 2 + webWindow.x >= 174) counts.childPointerDown++;
			else counts.row++;
		};

		assert.match(await run("element_click", { ref: row.ref }), /^element_click: sent\b/);
		assert.deepEqual(counts, { row: 1, childPointerDown: 0 });
		fullyCovered = true;
		assert.match(await run("element_click", { ref: row.ref, takeover: true }), /No checked pointer point.*using the centre/);
		assert.deepEqual(counts, { row: 1, childPointerDown: 1 });
	});
}

test("#46 separate Invoke and Toggle actions warn when no checked pointer point exists", async () => {
	await chromiumClickFixture("1");
	const group = { ref: "e3", role: "group", actions: ["scrollintoview"] };
	const icon = { ref: "e4", role: "image", actions: ["scrollintoview"] };
	impl.axElementAt = async () => icon;
	impl.axParent = async ref => ref === icon.ref ? group : webButton;

	assert.match(await run("element_click", { ref: "e1" }), /^element_click: sent\b/);
	icon.actions.push("invoke");
	assert.match(await run("element_click", { ref: "e1" }), /No checked pointer point.*using the centre/);
	icon.actions.pop();
	group.actions.push("toggle");
	assert.match(await run("element_click", { ref: "e1" }), /No checked pointer point.*using the centre/);
	assert.equal(called("click").length, 3);
});

test("#90 passive content and alternate UIA refs confirm the same click target", async () => {
	await chromiumClickFixture("1");
	const target = { ...webButton, title: "Save" };
	const alternate = { ...target, ref: "e6" };
	const image = { ref: "e5", role: "image" };
	const overlay = { ...target, ref: "e7", title: "Overlay" };
	const identity = ["RuntimeId", "ARRAY(42, 17, -3)"];
	let delivered;
	impl.axNode = async () => target;
	impl.axAttributes = async ref => {
		assert.ok([target.ref, alternate.ref].includes(ref), "only viable alternate refs need an identity read");
		return [...webAttributes, identity];
	};
	impl.axElementAt = async (_scope, x) => x < 174 ? image : overlay;
	impl.axParent = async ref => ref === image.ref ? alternate : undefined;
	impl.click = async (_id, x) => { delivered = x < 37 ? "Save" : "Overlay"; };

	const reply = await start("element_click", { ref: target.ref });
	assert.deepEqual(reply.structuredContent.verificationWarnings, []);
	assert.equal(delivered, "Save");
	assert.equal(called("click").length, 1);
});

test("a failed Chromium hit-test warns and delivers the click once", async () => {
	await chromiumClickFixture("1");
	impl.axElementAt = async () => { throw new Error("AxFailed: hit-test unavailable"); };
	const reply = await start("element_click", { ref: "e1" });
	assert.deepEqual(reply.structuredContent.verificationWarnings, [
		"Pointer verification failed: AxFailed: hit-test unavailable; using the centre of its visible bounds. The click may reach another control.",
	]);
	assert.equal(called("click").length, 1);
});

for (const composition of [false, true]) {
	test(`#90 ${composition ? "a composition host image" : "an empty hit-test"} leaves pointer evidence unavailable`, async () => {
		await chromiumClickFixture("1");
		const image = { ref: "e5", role: "image" };
		impl.axElementAt = async () => composition ? image : null;
		impl.axParent = async ref => ref === image.ref ? { ref: "e6", role: "window" } : null;
		const reply = await start("element_click", { ref: "e1" });
		assert.match(reply.structuredContent.verificationWarnings[0], /^Pointer verification unavailable/);
		assert.equal(reply.structuredContent.verificationWarnings.length, 1);
		assert.equal(called("click").length, 1);
	});
}

test("#90 a proven edge mismatch does not make an unresolved centre a proven miss", async () => {
	await chromiumClickFixture("1");
	const overlay = { ref: "e3", role: "button", title: "Edge overlay" };
	impl.axElementAt = async (_scope, x, y) => x === 150 && y === 94 ? overlay : null;
	const reply = await start("element_click", { ref: "e1" });
	assert.deepEqual(reply.structuredContent.verificationWarnings, [
		"Pointer verification unavailable for the Chromium element; using the centre of its visible bounds. The click may reach another control.",
	]);
	assert.deepEqual(called("click"), [["click", "1", 40, 28, { takeover: true, returnFocus: true }]]);
});

for (const reason of ["PermissionDenied: restricted target", "UserStopped: physical Escape", "InputFailed: the element is disabled"]) {
	test(`a hard hit-test failure still stops delivery: ${reason}`, async () => {
		await chromiumClickFixture("1");
		impl.axElementAt = async () => { throw new Error(reason); };
		await assert.rejects(start("element_click", { ref: "e1" }), error => error.message.includes(reason));
		assert.equal(called("click").length, 0);
	});
}

test("#46 a non-intercepting Chromium sibling does not block points inside its bounds", async () => {
	await chromiumClickFixture("1");
	impl.axParent = async ref => ref === "e1" ? { ref: "e5" } : null;
	impl.axChildren = async () => [webButton, { ...webButton, ref: "e3", role: "group" }];
	impl.axElementAt = async () => webButton;
	await run("element_click", { ref: "e1" });
	assert.deepEqual(called("axElementAt"), [["axElementAt", "1", 180, 106], ["axElementAt", "1", 180, 106]]);
	assert.deepEqual(called("click"), [["click", "1", 40, 28, { takeover: true, returnFocus: true }]]);
});

test("#46 Chromium hit-test points stay inside a window with fractional bounds", async () => {
	await chromiumClickFixture("1");
	const win = { ...webWindow, x: 100.67, y: 50.67, focused: true };
	const button = { ...webButton, x: 100.17, y: 50.17, width: 2.5, height: 2.5 };
	impl.listWindows = async () => [win];
	impl.axNode = async () => button;
	// An out-of-window point can still appear to hit the element when Chromium returns a cached result.
	impl.axElementAt = async (_scope, x, y) => (x < win.x || y < win.y || (x === 102 && y === 52)) ? button : { ref: "e3" };

	await run("element_click", { ref: "e1", takeover: true });
	assert.ok(called("axElementAt").every(([, , x, y]) => x >= Math.ceil(win.x) && y >= Math.ceil(win.y)));
	assert.deepEqual(called("click"), [["click", "1", (102 - win.x) / 2, (52 - win.y) / 2, { takeover: true }]]);
});

test("#46 Chromium rechecks an initial hit before accepting its point", async () => {
	await chromiumClickFixture("1");
	let centreHits = 0;
	impl.axElementAt = async (_scope, x) => x === 150 || (x === 180 && ++centreHits === 1) ? webButton : { ref: "e3" };
	await run("element_click", { ref: "e1" });
	assert.equal(centreHits, 2);
	assert.deepEqual(called("click"), [["click", "1", 25, 28, { takeover: true, returnFocus: true }]]);
});

test("#46 Chromium reports a fully covered element and delivers one click with either takeover route", async () => {
	await chromiumClickFixture();
	impl.axElementAt = async () => ({ ref: "e3", title: "Overlapping button" });
	for (const options of [{}, { takeover: true }])
		assert.match(await run("element_click", { ref: "e1", ...options }), /No checked pointer point.*using the centre/);
	assert.deepEqual(called("raiseWindow"), [["raiseWindow", "1"], ["raiseWindow", "2"], ["raiseWindow", "1"], ["raiseWindow", "2"]]);
	assert.equal(called("click").length, 2);
	assert.equal(called("axClick").length, 0);
	assert.equal(called("axPerform").length, 0);
});

test("#46 disabled Chromium elements cannot take focus or receive clicks", async () => {
	await chromiumClickFixture();
	impl.axAttributes = async () => [["FrameworkId", "STRING(Chrome)"], ["IsEnabled", "BOOL(false)"]];
	for (const options of [{}, { takeover: false }, { takeover: true }])
		await assert.rejects(start("element_click", { ref: "e1", ...options }), {
			message: "InputFailed: the element is disabled; no input was sent. Retry element_click once the element is enabled.",
		});
	for (const method of ["raiseWindow", "axElementAt", "click", "axClick", "axPerform"]) assert.equal(called(method).length, 0, method);
});

test("#46 Chromium warns and sends once if foreground changes after the hit-test", async () => {
	await chromiumClickFixture();
	const roster = impl.listWindows;
	impl.axElementAt = async () => {
		impl.listWindows = async () => (await roster()).map(w => ({ ...w, focused: w.id === "3" }));
		return webButton;
	};
	assert.match(await run("element_click", { ref: "e1" }), /window changed during the hit-test; pointer placement is unconfirmed/);
	assert.deepEqual(called("raiseWindow"), [["raiseWindow", "1"]]);
	assert.equal(called("click").length, 1);
});

test("#46 a cancelled Chromium hit-test restores focus without clicking", async () => {
	await chromiumClickFixture();
	const entered = deferred();
	const hit = deferred();
	impl.axElementAt = async () => {
		entered.resolve();
		return hit.promise;
	};
	const id = ++nextId;
	const pending = assert.rejects(start("element_click", { ref: "e1" }, id), /Cancelled: element_click stopped before sending pointer input/);
	await entered.promise;
	cancelRequest(id);
	hit.resolve(webButton);
	await pending;
	assert.deepEqual(called("raiseWindow"), [["raiseWindow", "1"], ["raiseWindow", "2"]]);
	assert.equal(called("click").length, 0);
});

test("#46 background-only Chromium clicks send nothing and give one manual recovery step", async () => {
	impl.axQuery = async () => [{ ref: "e1", role: "button", title: "Web button" }];
	await run("ax_find", { target: "1" });
	impl.axAttributes = async () => webAttributes;
	impl.axClick = async () => undefined;
	impl.listWindows = async () => [{ id: "1", title: "Scratch host" }, { id: "2", title: "Cover", app: "Notepad", pid: 42, focused: true }];
	const refusal = "BackgroundUnavailable: window 1's Chromium element requires system pointer input; no input was sent. ";
	const recovery = 'Foreground is currently held by id 2 "Cover" (Notepad, pid 42). Ask the user to perform the action manually in the target window.';
	await assert.rejects(start("element_click", { ref: "e1", takeover: false }), {
		message: `${refusal}This call selected background-only input. ${recovery}`,
	});
	assert.equal(called("axClick").length, 0);
	assert.equal(called("axPerform").length, 0);
});

test("#46 unscoped Chromium refs identify the top-level window before describing the foreground", async () => {
	let foreground = "1";
	impl.listWindows = async () => [
		{ id: "1", title: "Scratch host", pid: 42, focused: foreground === "1" },
		{ id: "2", title: "Cover", app: "Notepad", pid: 42, focused: foreground === "2" },
	];
	impl.axQuery = async () => [{ ref: "e1", role: "button" }];
	impl.axElementAt = async () => ({ ref: "e2", role: "button" });
	impl.axFocused = async () => ({ ref: "e3", role: "button", focused: true });
	impl.axAttributes = async ref => ref === "e4" ? [["NativeWindowHandle", "I4(8)"]]
		: ref === "e5" ? [["NativeWindowHandle", "I4(1)"]]
		: [...webAttributes, ["NativeWindowHandle", "I4(0)"]];
	impl.axParent = async ref => ({ ref: ref === "e4" ? "e5" : "e4" });
	const refusal = "BackgroundUnavailable: window 1's Chromium element requires system pointer input; no input was sent. This call selected background-only input. ";
	for (const [source, args, ref] of [
		["ax_find", { target: "desktop" }, "e1"],
		["ax_element_at", { x: 20, y: 20 }, "e2"],
		["ax_focused", {}, "e3"],
	]) {
		await run(source, args);
		await assert.rejects(start("element_click", { ref, takeover: false }), {
			message: `${refusal}The target is already in the foreground. Ask the user to perform the action manually.`,
		});
	}

	foreground = "2";
	await assert.rejects(start("element_click", { ref: "e2", takeover: false }), { message: refusal +
		'Foreground is currently held by id 2 "Cover" (Notepad, pid 42). Ask the user to perform the action manually in the target window.' });

	impl.axParent = async () => null;
	await assert.rejects(start("element_click", { ref: "e3", takeover: false }), { message:
		"BackgroundUnavailable: the Chromium element requires system pointer input; no input was sent. This call selected background-only input. " +
		"The target window could not be identified. Ask the user to perform the action manually.",
	});
	assert.equal(called("axClick").length, 0);
});

test("#46 explicit takeover still checks the Chromium hit and leaves native clicks on their existing route", async () => {
	await chromiumClickFixture("1");
	assert.match(await run("element_click", { ref: "e1", takeover: true }), /^element_click: sent/);
	assert.deepEqual(called("click"), [["click", "1", 25, 28, { takeover: true }]]);
	assert.equal(called("raiseWindow").length, 0);
	assert.match(await run("element_click", { ref: "e2", takeover: true }), /^element_click: sent/);
	assert.deepEqual(called("axClick"), [["axClick", "e2", { takeover: true }]]);
});

test("#27 confirmed higher-integrity targets still receive the original refusal", async () => {
	const refusal = "PermissionDenied: window 7 cannot receive synthetic input: process 27 runs at high integrity, above this process's medium integrity, so Windows UIPI discards input sent to it; run omp at the same integrity level to drive it";
	impl.keyChord = async () => { throw new Error(refusal); };
	await assert.rejects(start("press_keys", { target: "7", keys: "7", takeover: true }), error => {
		assert.equal(error.message, refusal);
		assert.equal(tidyNativeError(error.message), refusal);
		return true;
	});
	assert.equal(called("keyChord").length, 1);
});

test("#24 ax_tree defaults to text and renders optional PNG frames with a summary", async () => {
	const snapshot = Array.from({ length: 40 }, (_, i) => '- button "OK" [ref=e' + (101 + i) + "]").join("\n");
	impl.listWindows = async () => [{ id: "7", title: "Sample dialog" }];
	impl.axSnapshot = async () => ({
		text: snapshot, nodeCount: 40, truncated: true, covered: true,
	});
	const plain = await start("ax_tree", { target: "7" });
	assert.match(textOf(plain), /^- button "OK" \[ref=e101\]/);
	assert.deepEqual(await start("ax_tree", { target: "7", format: "text" }), plain);

	const framed = await start("ax_tree", { target: "7", format: "frames", maxNodes: 5 });
	assert.deepEqual(framed.content.map(block => block.type), ["text", "text", "image"]);
	assert.match(textOf(framed), /nodes=40 refs=40 frames=1/);
	const { width, height } = pngOf(framed);
	assert.equal(captionOf(framed), `Caption: 7 "Sample dialog" ${width}x${height} AX tree page 1/1 (covered); supersedes: none`);
	assert.match(textOf(framed), /Page 1: ≈\d+ tokens .*Claude-style estimate/);
	assert.match(textOf(framed), /ax_find/);
	assert.match(textOf(framed), /truncated/);
	assert.match(textOf(framed), /covered/);
	assert.doesNotMatch(textOf(framed), /button "OK"/);
	assert.deepEqual(called("axSnapshot").at(-1), ["axSnapshot", "7", { maxNodes: 5 }]);
	await assert.rejects(start("ax_tree", { target: "7", format: "pdf" }), /format must be/);
});

test("#24 ax_tree returns the full text when the frame estimate would cost more", async () => {
	const snapshot = '- button "OK" [ref=e101]';
	impl.axSnapshot = async () => ({ text: snapshot, nodeCount: 1 });
	const reply = await start("ax_tree", { target: "7", format: "frames" });
	assert.equal(reply.content.length, 1);
	assert.match(textOf(reply), /^- button "OK" \[ref=e101\]\nnodes=1\nFrames would cost ≈\d+ tokens vs ≈\d+ as text; returned text\.$/);
});

test("#24 ax_tree caps cheaper frames and explains how to get the remaining nodes", async () => {
	const snapshot = Array.from({ length: 1900 }, (_, i) => '- cell "Data row" [ref=e' + (i + 1) + "]").join("\n");
	impl.axSnapshot = async () => ({ text: snapshot, nodeCount: 1900, truncated: true });
	const reply = await start("ax_tree", { target: "7", format: "frames" });
	assert.equal(reply.content.filter(block => block.type === "image").length, 12);
	assert.match(textOf(reply), /nodes=1900 refs=1872 frames=12/);
	assert.match(textOf(reply), /showing 12 of 13 pages.*maxNodes.*ax_find within/);
	for (let page = 1; page <= 12; page++) {
		const caption = reply.content[page * 2 - 1];
		assert.equal(caption.type, "text");
		assert.match(caption.text, new RegExp(`^Caption: 7 \\d+x\\d+ AX tree page ${page}/13; supersedes: none`));
		assert.equal(reply.content[page * 2].type, "image");
	}
});

test("#24 adding rows cannot make an expensive sparse prefix look cheaper by hiding the tail", async () => {
	const sparse = Array.from({ length: 4000 }, (_, i) =>
		'- cell "' + (i % 156 === 0 ? "x".repeat(80) : "x") + '" [ref=e' + (i + 1) + "]");
	const denseTail = Array.from({ length: 4000 - 1872 }, (_, i) =>
		'- cell "' + "y".repeat(80) + '" [ref=e' + (1873 + i) + "]");
	for (const rows of [sparse.slice(0, 1872), sparse, [...sparse.slice(0, 1872), ...denseTail]]) {
		impl.axSnapshot = async () => ({ text: rows.join("\n"), nodeCount: rows.length });
		const reply = await start("ax_tree", { target: "7", format: "frames" });
		assert.equal(reply.content.length, 1);
		assert(textOf(reply).includes(rows.at(-1)));
		const comparison = rows.at(-1).includes("yyy") ? " as text for the shown nodes" : " as text";
		assert(textOf(reply).endsWith(comparison + "; returned text."));
	}
});

test("capabilities identifies the running tool schema independently of package version", async () => {
	const first = JSON.parse(await run("capabilities"));
	assert.match(first.serverVersion, /^\d+\.\d+\.\d+/);
	assert.match(first.toolSchemaVersion, /^[a-f0-9]{16}$/);
	assert.equal(JSON.parse(await run("capabilities")).toolSchemaVersion, first.toolSchemaVersion);
});

// ---------- #3: a stuck UI Automation call must not wedge the server ----------
test("#3 a hung accessibility read times out at the AX deadline and the next call gets a new session", async () => {
	impl.axSnapshot = never;
	await assert.rejects(start("ax_tree", { target: "1" }), /^Error: Timeout: ax_tree did not finish within 150 ms.*session was recycled/s);
	assert.equal(sessions[0].closed, true);
	impl.axSnapshot = async () => ({ text: "- window", nodeCount: 1 });
	assert.match(await run("ax_tree", { target: "1" }), /- window/);
	assert.equal(sessions.length, 2);
});

test("#3 list_windows answers while another call is stuck", async () => {
	const entered = deferred();
	const ax = deferred();
	impl.axQuery = () => {
		entered.resolve();
		return ax.promise;
	};
	impl.listWindows = async () => [{ id: "7", app: "a", title: "t" }];
	const stuck = start("ax_find", { target: "1" });
	stuck.catch(() => {});
	await entered.promise;
	try {
		assert.match(await run("list_windows"), /"id": "7"/);
		assert.equal(sessions[0].closed, false, "listed before recycling the stuck AX session");
	} finally {
		ax.resolve([]);
		await stuck;
	}
});

test("#3 reset_session succeeds at once when the old worker will not close, and fails the stuck call", async () => {
	const entered = deferred();
	impl.axQuery = () => {
		entered.resolve();
		return never();
	};
	impl.close = async () => {
		throw new Error("Timeout: timed out closing native desktop worker");
	};
	const stuck = start("ax_find", { target: "1" });
	const failed = assert.rejects(stuck, /Cancelled: ax_find: reset_session closed the session/);
	await entered.promise;
	const reply = await run("reset_session");
	assert.match(reply, /^session closed\nwarning: .*abandoned.*timed out closing/);
	await failed;
});

test("#3 a client cancel frees the queue even when the native call ignores it", async () => {
	const entered = deferred();
	impl.typeText = () => {
		entered.resolve();
		return never();
	};
	impl.listDisplays = async () => [];
	impl.axFocused = async () => null;
	const stuck = start("type_text", { target: "1", text: "x" }, "req-a");
	const skipped = start("type_text", { target: "1", text: "y" }, "req-b");
	const first = assert.rejects(stuck, /Cancelled: type_text: the client cancelled/);
	const second = assert.rejects(skipped, /cancelled before it started; nothing was sent/);
	await entered.promise;
	cancelRequest("req-b");
	cancelRequest("req-a");
	await first;
	await second;
	assert.equal(called("typeText").length, 1, "the cancelled queued call sent nothing");
	assert.equal(await run("ax_focused"), "null");
});

test("#93 ax_focused returns null for an unfocused ancestor without changing the foreground", async () => {
	const edit = { ref: "e7", role: "textfield", focused: true };
	for (const node of [{ ref: "e6", role: "group", nativeRole: "Pane", focused: false }, null, edit]) {
		impl.axFocused = async () => node;
		assert.deepEqual(JSON.parse(await run("ax_focused")), node === edit ? edit : null);
	}
	assert.deepEqual(log, [["axFocused"], ["axFocused"], ["axFocused"]]);
});

test("#3 a native reply that its worker is still busy recycles the session", async () => {
	impl.click = async () => {
		throw new Error("AxUnconfirmed: desktop action may already have been sent, but the operation did not reply in time; inspect before retrying");
	};
	await assert.rejects(start("click", { target: "1", x: 1, y: 1 }), /did not reply in time.*session was recycled/s);
	assert.equal(sessions.find(session => !session.audit).closed, true);
});

// ---------- #4: a press that opens a modal ----------
const main = { id: "1", pid: 10, app: "Excel", title: "Book1", focused: false };
const dialog = { id: "2", pid: 10, app: "Excel", title: "All done", focused: true };

test("#4 a popup during AX takeover activation is not evidence of a press", async t => {
	const setTimeout = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => setTimeout(callback, ms === 30 ? 5 : ms, ...args));
	let front = "9";
	let open = false;
	let presses = 0;
	impl.listWindows = async () => [
		{ ...main, focused: front === "1" },
		{ id: "9", pid: 42, focused: front === "9" },
		...(open ? [{ ...dialog, focused: false }] : []),
	];
	impl.axQuery = async () => [{ ref: "e1" }];
	impl.axPerform = async () => {
		if (front !== "1")
			throw new Error("BackgroundUnavailable: window 1 (Chrome_WidgetWin_1) can take foreground during UI Automation actions; no action was sent; use coordinate input instead");
		presses++;
	};
	impl.raiseWindow = async id => {
		if (id === "1") {
			open = true;
			await sleep(40);
		}
		front = id;
	};
	await start("ax_find", { target: "1" });
	const reply = await run("element_press", { ref: "e1" });
	assert.doesNotMatch(reply, /new window|recycled/);
	assert.match(reply, /ran in takeover.*focus was handed back/);
	assert.deepEqual([presses, front], [1, "9"]);
});

test("#4 element_press returns once the modal it opened appears, although Invoke is still blocked", async () => {
	let open = false;
	impl.listWindows = async () => (open ? [main, dialog] : [main]);
	impl.axQuery = async () => [{ ref: "e1" }];
	impl.axPerform = () => {
		open = true;
		return never();
	};
	await start("ax_find", { target: "1" });
	const reply = await run("element_press", { ref: "e1" });
	assert.match(reply, /press sent on e1: delivered.*new window opened: id 2 "All done".*Do not repeat/);
	assert.match(reply, /session was recycled/);
	assert.doesNotMatch(reply, /Verify with a fresh read/);
});

test("#4 element_press reports success when Invoke fails after its modal opened", async () => {
	let open = false;
	impl.listWindows = async () => (open ? [main, dialog] : [main]);
	impl.axQuery = async () => [{ ref: "e1" }];
	impl.axPerform = async () => {
		open = true;
		throw new Error("AxFailed: UI Automation failed");
	};
	await start("ax_find", { target: "1" });
	assert.match(await run("element_press", { ref: "e1" }), /delivered\. The native call then reported "AxFailed.*id 2/);
});

test("#4 element_press still fails when nothing opened, and ignores other processes' windows", async () => {
	let open = false;
	impl.listWindows = async () => (open ? [main, { ...dialog, pid: 99 }] : [main]);
	impl.axQuery = async () => [{ ref: "e1" }];
	impl.axPerform = async () => {
		open = true;
		throw new Error("AxFailed: UI Automation failed");
	};
	await start("ax_find", { target: "1" });
	await assert.rejects(start("element_press", { ref: "e1" }), /^Error: AxFailed: UI Automation failed$/);
	impl.axPerform = never;
	await assert.rejects(start("element_press", { ref: "e1" }), /Timeout: element_press did not finish within 150 ms/);
});

test("element_press delivers every press alias through the Windows default action", async () => {
	let presses = 0;
	impl.axPerform = async (_ref, action) => {
		if (action !== "press") throw new Error(`AxFailed: unsupported UI Automation action '${action}'`);
		presses++;
	};
	const aliases = ["AXInvoke", "AXPress", "invoke", "press", "  aXiNvOkE  "];
	for (const action of aliases) await run("element_press", { ref: "e1", action });
	assert.equal(presses, aliases.length);
});

test("element_press refuses unknown actions before native access and preserves specific actions", async () => {
	for (const action of ["", "  ", "AX", "zoom", "constructor"]) {
		await assert.rejects(start("element_press", { ref: "e1", action }),
			/^Error: InvalidArguments: unsupported action .*; valid actions: press, toggle, expand, collapse, select, scrollintoview; nothing was sent$/);
	}
	assert.equal(sessions.length, 0);

	const completed = [];
	const actions = ["toggle", "expand", "collapse", "select", "scrollintoview"];
	impl.axPerform = async (_ref, action) => {
		if (!actions.includes(action)) throw new Error(`AxFailed: unsupported UI Automation action '${action}'`);
		completed.push(action);
	};
	for (const action of actions) await run("element_press", { ref: "e1", action });
	assert.deepEqual(completed, actions);
});

// ---------- #10: window id spellings ----------
test("#10 a window:<id> target is the bare id, and raise_window takes target as an alias of id", async () => {
	impl.capture = async () => ({ target: "5", width: 2, height: 2, sourceWidth: 2, sourceHeight: 2, coordinateWidth: 2, coordinateHeight: 2, data: new Uint8Array() });
	impl.raiseWindow = async () => {};
	await run("screenshot", { target: "window:5" });
	assert.equal(called("capture")[0][1], "5");
	assert.match(await run("raise_window", { target: "window:6" }), /^raised 6\b/);
	assert.match(await run("raise_window", { id: "7" }), /^raised 7\b/);
	assert.deepEqual(called("raiseWindow").map(c => c[1]), ["6", "7"]);
	await assert.rejects(start("raise_window", {}), /InvalidArguments: missing required "id"/);
	await assert.rejects(start("raise_window", { id: "1", target: "2" }), /both "id" and "target"/);
});

// ---------- #6: tabs in type_text ----------
test("#6 type_text sends each \\t as a Tab key press between the typed parts", async () => {
	impl.typeText = async () => ({});
	impl.keyChord = async () => ({});
	await run("type_text", { target: "1", text: "Item\tPrice\n" });
	assert.deepEqual(
		log.filter(c => c[0] === "typeText" || c[0] === "keyChord").map(c => [c[0], c[2]]),
		[["typeText", "Item"], ["keyChord", ["tab"]], ["typeText", "Price\n"]],
	);
});

test("#6 a takeover rerun after a tab goes on from the step that sent nothing", async () => {
	impl.typeText = async () => ({});
	impl.keyChord = async (target, keys, opts) => {
		if (!opts.takeover) throw new Error("BackgroundUnavailable: this window ignores posted keys; nothing was sent");
		return {};
	};
	const reply = await run("type_text", { target: "1", text: "a\tb" });
	assert.match(reply, /ran in takeover/);
	assert.deepEqual(
		log.filter(c => c[0] === "typeText" || c[0] === "keyChord").map(c => [c[0], c[2], !!c[3].takeover]),
		[["typeText", "a", false], ["keyChord", ["tab"], false], ["keyChord", ["tab"], true], ["typeText", "b", true]],
	);
});

test("I type_text waits after a Tab that text follows, not after a trailing or doubled Tab", async t => {
	const at = [];
	const setTimeout = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
		if (ms !== 100) return setTimeout(callback, ms, ...args);
		at.push("settle");
		return setTimeout(callback, 0, ...args);
	});
	impl.typeText = async (target, text) => void at.push("text" + text);
	impl.keyChord = async () => void at.push("tab");
	await run("type_text", { target: "1", text: "a\t\tb\t" });
	assert.deepEqual(at, ["texta", "tab", "tab", "settle", "textb", "tab"]);
});

// ---------- #8: exact matches in ax_find ----------
const fonts = [
	{ ref: "e1", role: "listitem", title: "Aptos ExtraBold" },
	{ ref: "e2", role: "listitem", title: "Arial Rounded MT Bold" },
	{ ref: "e3", role: "listitem", title: "Bold" },
	{ ref: "e4", role: "listitem", title: "Bold Italic" },
];

test("#8 ax_find puts exact title matches first, past the caller's limit", async () => {
	impl.axQuery = async (target, q) => fonts.slice(0, q.limit);
	const found = JSON.parse(await run("ax_find", { target: "1", title: "Bold", limit: 2 }));
	assert.deepEqual(found.map(n => n.ref), ["e3", "e1"]);
	assert.ok(called("axQuery")[0][2].limit >= 200, "native is asked for a wider pool");
});

test("#8 ax_find exact: true returns only whole-label matches, case-insensitive", async () => {
	impl.axQuery = async () => fonts;
	assert.deepEqual(JSON.parse(await run("ax_find", { target: "1", title: " bold ", exact: true })).map(n => n.ref), ["e3"]);
	assert.equal(await run("ax_find", { target: "1", title: "Bol", exact: true }), "[]");
	impl.axQuery = async (target, q) => {
		assert.equal(q.limit, undefined, "no title: the query is passed through");
		return fonts;
	};
	assert.equal(JSON.parse(await run("ax_find", { target: "1", role: "listitem" })).length, 4);
});

// ---------- turn 4 ----------
test("a click on an unknown window with no capture says the window is missing, not that a screenshot is", async () => {
	impl.listWindows = async () => [{ id: "1", pid: 5, app: "App", title: "Doc", focused: true }];
	impl.click = async () => {
		throw new Error("InvalidCoordinateFrame: no capture of '999999' yet — take a screenshot of this target first");
	};
	const err = await start("click", { target: "999999", x: 1, y: 1 }).then(() => undefined, e => e.message);
	assert.match(err, /^WindowNotFound: window 999999 is not in list_windows; nothing was sent\nOpen windows/);
	const known = await start("click", { target: "1", x: 1, y: 1 }).then(() => undefined, e => e.message);
	assert.match(known, /^InvalidCoordinateFrame: .*pass frame: "window"/);
});

// ---------- turn 2 dogfood findings ----------
test("list_applications caps an unfiltered list and says how to narrow it; a small list is unchanged", async () => {
	const apps = Array.from({ length: 120 }, (_, i) => ({ id: `app${i}`, name: `App ${i}` }));
	impl.listApplications = async () => apps;
	const r = await start("list_applications", {});
	assert.equal(JSON.parse(r.content[0].text).length, 50);
	assert.match(r.content[1].resource.text, /showing 50 of 120 applications; pass query/);
	assert.equal(JSON.parse((await start("list_applications", { limit: 200 })).content[0].text).length, 120);
	impl.listApplications = async () => apps.slice(0, 3);
	const small = await start("list_applications", { query: "App" });
	assert.equal(small.content.length, 1);
	assert.equal(JSON.parse(small.content[0].text).length, 3);
});

test("an unknown option lists the tool's valid options", async () => {
	await assert.rejects(start("list_windows", { waitMs: 1 }), /unknown option "waitMs" \(valid options: app, title, limit, wait\)/);
});

test("a XAML keystroke with no foreground window does not suggest element_press", async () => {
	impl.listWindows = async () => [{ id: "1", pid: 5 }];
	impl.keyChord = async (_t, _k, opts) => {
		if (!opts.takeover) throw new Error("BackgroundUnavailable: window 1 (Notepad) drops background key_combo events: XAML hosts read keyboard input only from the system input queue; no input was sent");
		throw new Error("InputFailed: cannot save the current foreground window");
	};
	const err = await start("press_keys", { target: "1", keys: "ctrl+s" }).then(() => undefined, e => e.message);
	assert.match(err, /this XAML window takes keys only from the foreground.*ask the user/);
	assert.doesNotMatch(err, /element_press \//);
});

test("fallback sends background-capable input even when no window has focus", async () => {
	impl.listWindows = async () => [{ id: "1", pid: 5 }];
	let field = "";
	impl.typeText = async (_target, value, opts) => {
		if (opts.takeover) throw new Error("InputFailed: cannot save the current foreground window; no input was sent");
		field += value;
	};
	assert.match(await run("type_text", { target: "1", text: "draft" }), /^type_text: sent/);
	assert.equal(field, "draft");
	assert.equal(called("typeText").length, 1);
});

test("#39 Chromium without a foreground window gets one recovery step across input routes", async () => {
	const cases = [
		["press_keys", { target: "1", keys: "enter" }, "keyChord", "window 1 (Chrome_WidgetWin_1) drops background keystroke events: Chromium requires input originating from the system input queue"],
		["element_press_keys", { ref: "e1", keys: "enter" }, "axKeyChord", "this element of window 1 is drawn without a control window of its own, so background keys cannot address it, and focusing it would bring the window to the front"],
		["element_type", { ref: "e1", text: "new" }, "axType", "window 1 (WindowsForms10.Window.8) has an embedded Chromium renderer"],
	];
	for (const [tool, args, method, reason] of cases) {
		impl[method] = async (_target, _input, opts) => {
			if (!opts.takeover) throw new Error(`BackgroundUnavailable: ${reason}; no input was sent`);
			throw new Error("InputFailed: cannot save the current foreground window");
		};
		await assert.rejects(start(tool, args), { message: "InputFailed: cannot save the current foreground window. No window is in the foreground to hand focus back to. Ask the user to bring the target window to the foreground." });
		assert.deepEqual(called(method).map(c => c[3].takeover), [undefined, true]);
	}
});

test("#39 Chromium background-only input requests a manual action without attempting takeover", async () => {
	impl.listWindows = async () => [{ id: "2", title: "Scratch", app: "Notepad", pid: 42, focused: true }];
	const refusal = "BackgroundUnavailable: window 1 (Chrome_WidgetWin_1) drops background keystroke events: Chromium requires input originating from the system input queue; no input was sent";
	impl.keyChord = async () => { throw new Error(refusal); };
	await assert.rejects(start("press_keys", { target: "1", keys: "enter", takeover: false }), { message: `${refusal}. This call selected background-only input. ` +
		'Foreground is currently held by id 2 "Scratch" (Notepad, pid 42). Ask the user to perform the action manually in the target window.',
	});
	assert.deepEqual(called("keyChord").map(c => c[3].takeover), [false]);
});

test("a refusal that may have sent input does not claim retries", async () => {
	impl.keyChord = async (_t, _k, opts) => {
		if (!opts.takeover) throw new Error("BackgroundUnavailable: modifier chords need the foreground; nothing was sent");
		throw new Error("InputFailed: Windows refused to activate the exact target window 1; input may have been sent");
	};
	const err = await start("press_keys", { target: "1", keys: "ctrl+h" }).then(() => undefined, e => e.message);
	assert.doesNotMatch(err, /times in a row/);
});

// ---------- a refused activation is retried ----------
const REFUSED = "InputFailed: Windows refused to activate the exact target window 1; no input was sent";
test("a takeover refused by the foreground lock is retried and the reply says so", async () => {
	let refusals = 2;
	impl.keyChord = async (_t, _k, opts) => {
		if (!opts.takeover) throw new Error("BackgroundUnavailable: modifier chords need the foreground; nothing was sent");
		if (refusals-- > 0) throw new Error(REFUSED);
	};
	const reply = await run("press_keys", { target: "1", keys: "ctrl+h" });
	assert.match(reply, /^press_keys: sent\nWindows refused to bring the window forward 2 times; the retry worked\npress_keys ran in takeover/);
	assert.equal(called("keyChord").length, 4);
	refusals = 1;
	assert.match(await run("press_keys", { target: "1", keys: "ctrl+h", takeover: true }), /refused to bring the window forward once; the retry worked/);
});

test("a refused activation stops after two retries, and other takeover errors are not retried", async () => {
	impl.keyChord = async (_t, _k, opts) => {
		if (!opts.takeover) throw new Error("BackgroundUnavailable: modifier chords need the foreground; nothing was sent");
		throw new Error(REFUSED);
	};
	await assert.rejects(start("press_keys", { target: "1", keys: "ctrl+h" }), /refused it 3 times in a row/);
	assert.equal(called("keyChord").length, 4);
	log = [];
	impl.keyChord = async () => {
		throw new Error("InputFailed: Windows refused to activate the exact target window 1; input may have been sent");
	};
	await assert.rejects(start("press_keys", { target: "1", keys: "ctrl+h", takeover: true }), /may have been sent/);
	assert.equal(called("keyChord").length, 1);
});

test("a refused activation after retries names the window holding the foreground", async () => {
	const blocker = { id: "99", title: "Open with", app: "OpenWith", pid: 4321, focused: true };
	impl.listWindows = async () => [{ id: "1", title: "Sheet", app: "Excel", pid: 10, focused: false }, blocker];
	impl.keyChord = async (_t, _k, opts) => {
		if (!opts.takeover) throw new Error("BackgroundUnavailable: modifier chords need the foreground; nothing was sent");
		throw new Error(REFUSED);
	};
	await assert.rejects(
		start("press_keys", { target: "1", keys: "ctrl+h" }),
		/Foreground is currently held by id 99 "Open with" \(OpenWith, pid 4321\)\. Ask the user to bring the target window to the foreground\.$/,
	);
	await assert.rejects(
		start("press_keys", { target: "1", keys: "ctrl+h", takeover: true }),
		/Foreground is currently held by id 99 "Open with" \(OpenWith, pid 4321\)\. Ask the user to bring the target window to the foreground\.$/,
	);
});

test("a refused activation with no focused app window explains the unlisted foreground holder", async () => {
	impl.listWindows = async () => [{ id: "1", title: "Sheet", app: "Excel", pid: 10, focused: false }];
	impl.keyChord = async () => {
		throw new Error(REFUSED);
	};
	await assert.rejects(
		start("press_keys", { target: "1", keys: "ctrl+h", takeover: true }),
		/refused it 3 times in a row\)\. The foreground holder is unavailable in list_windows\. Ask the user to bring the target window to the foreground\.$/,
	);
});

test("raise_window retries a foreground-lock refusal and names the holder when all retries fail", async () => {
	const RAISE_LOCK = "InputFailed: Windows refused to raise window 1 (foreground lock)";
	let refusals = 2;
	impl.raiseWindow = async () => {
		if (refusals-- > 0) throw new Error(RAISE_LOCK);
	};
	const reply = await run("raise_window", { id: "1" });
	assert.match(reply, /^raised 1\nWindows refused to bring the window forward 2 times; the retry worked\b/);
	assert.equal(called("raiseWindow").length, 3);

	log = [];
	impl.listWindows = async () => [{ id: "99", title: "Open with", app: "OpenWith", pid: 4321, focused: true }];
	impl.raiseWindow = async () => {
		throw new Error(RAISE_LOCK);
	};
	await assert.rejects(
		start("raise_window", { id: "1" }),
		/Foreground is currently held by id 99 "Open with" \(OpenWith, pid 4321\)\. Ask the user to bring the target window to the foreground\.$/,
	);
	assert.equal(called("raiseWindow").length, 3);
});

// ---------- #2: a takeover keystroke that opens a dialog ----------
test("#2 press_keys succeeds when its takeover rerun opened a window of the target's process", async () => {
	impl.listWindows = async () => [main, dialog];
	impl.keyChord = async (target, keys, opts) => {
		if (!opts.takeover) throw new Error("BackgroundUnavailable: modifier chords need the foreground; nothing was sent");
		throw new Error("InputFailed: foreground changed during takeover; left the newly active window untouched");
	};
	const reply = await run("press_keys", { target: "1", keys: "ctrl+h" });
	assert.match(reply, /^press_keys: sent\npress_keys ran in takeover because modifier chords need the foreground\nit opened id 2 "All done".*do not repeat/s);
	assert.equal(called("keyChord").length, 2, "not sent a third time");
	impl.keyChord = async () => {
		throw new Error("InputFailed: foreground changed during takeover; left the newly active window untouched");
	};
	assert.match(await run("press_keys", { target: "1", keys: "alt+e", takeover: true }), /^press_keys: sent\nit opened id 2/);
});

test("#2 press_keys still fails when another process took the foreground", async () => {
	impl.listWindows = async () => [main, { ...dialog, pid: 99 }];
	impl.keyChord = async () => {
		throw new Error("InputFailed: foreground changed during takeover; left the newly active window untouched");
	};
	await assert.rejects(start("press_keys", { target: "1", keys: "ctrl+h", takeover: true }), /^Error: InputFailed: foreground changed/);
});

// ---------- #5: element_set_value falls back to typed input ----------
test("#5 element_set_value types the value when the accessibility write does not stick", async () => {
	impl.axSetValue = async () => {
		throw new Error('AxFailed: wrote 11 characters, but the field now reads "General"');
	};
	impl.axKeyChord = async () => ({});
	impl.axType = async () => ({});
	impl.axNode = async () => ({ value: "dd-mmm-yyyy" });
	const reply = await run("element_set_value", { ref: "e4", value: "dd-mmm-yyyy" });
	assert.match(reply, /^value set on e4 by selecting its text and typing, because .*now reads "General"/);
	assert.deepEqual(
		log.filter(c => ["axSetValue", "axKeyChord", "axType", "axNode"].includes(c[0])).map(c => c.slice(0, 3)),
		[["axSetValue", "e4", "dd-mmm-yyyy"], ["axKeyChord", "e4", ["ctrl", "a"]], ["axType", "e4", "dd-mmm-yyyy"], ["axNode", "e4"]],
	);
});

test("#5 element_set_value reports what the field reads when typing did not stick either, and rethrows other errors", async () => {
	impl.axSetValue = async () => {
		throw new Error("AxFailed: UI Automation failed");
	};
	impl.axKeyChord = async () => ({});
	impl.axType = async () => ({});
	impl.axNode = async () => ({ value: "Custom" });
	await assert.rejects(start("element_set_value", { ref: "e4", value: "List" }), /did not stick.*field reading "Custom"\. Keys were sent/);
	impl.axSetValue = async () => {
		throw new Error("StaleRef: e4 is gone");
	};
	log.length = 0;
	await assert.rejects(start("element_set_value", { ref: "e4", value: "List" }), /^Error: StaleRef/);
	assert.equal(called("axKeyChord").length, 0, "no keys sent");
});

const wpfClickRefusal = "BackgroundUnavailable: window 1 (HwndWrapper[Scratch (Preview).exe;;fixture]) drops background mouse_click events: " +
	"WPF ignores posted pointer and text input, and posted keys unless it owns the foreground; no input was sent";
const wpfBackgroundOnlyRefusal = `${wpfClickRefusal}. This call selected background-only input. `;

test("#50 a covered WPF button names the foreground holder without retrying the click", async () => {
	let covered = true;
	let presses = 0;
	impl.listWindows = async () => [
		{ id: "1", title: "WPF button", app: "Scratch", pid: 5, focused: !covered },
		{ id: "2", title: "Scratch note", app: "Notepad", pid: 42, focused: covered },
	];
	impl.axQuery = async () => [{ ref: "e1", role: "button" }];
	await run("ax_find", { target: "1", role: "button" });
	impl.axAttributes = async () => [["FrameworkId", "STRING(WPF)"]];
	impl.axClick = async () => {
		if (covered) throw new Error(wpfClickRefusal);
		presses++;
	};
	const args = { ref: "e1", takeover: false };
	await assert.rejects(start("element_click", args), { message: wpfBackgroundOnlyRefusal +
		'Foreground is currently held by id 2 "Scratch note" (Notepad, pid 42). Ask the user to bring the target window to the foreground.',
	});
	assert.equal(presses, 0);
	covered = false;
	assert.match(await run("element_click", args), /^element_click: sent/);
	assert.equal(presses, 1);
	assert.deepEqual(called("axClick"), [["axClick", "e1", { takeover: false }], ["axClick", "e1", { takeover: false }]]);
	assert.deepEqual(log.filter(([method]) => ["click", "raiseWindow", "axPerform"].includes(method)), []);
});

test("#50 a WPF refusal gives one step for the observed foreground state", async () => {
	impl.axClick = async () => { throw new Error(wpfClickRefusal); };
	for (const [windows, recovery] of [
		[[{ id: "2", focused: false }], "The foreground holder is unavailable in list_windows. Ask the user to bring the target window to the foreground."],
		[[{ id: "1", focused: true }], "The click point could not be verified in the foreground window. Ask the user to perform the click manually in the target window."],
	]) {
		impl.listWindows = async () => windows;
		await assert.rejects(start("element_click", { ref: "e1", takeover: false }), { message: wpfBackgroundOnlyRefusal + recovery });
	}
	assert.deepEqual(called("axClick").map(call => call.at(-1).takeover), [false, false]);
});

test("#50 the WPF refusal names the hit-tested cover even when another window has focus", async () => {
	const target = { id: "1", title: "WPF window", app: "Scratch", pid: 5, x: 10, y: 10, width: 100, height: 80, focused: true };
	const cover = { id: "2", title: "TopMost cover", app: "Scratch", pid: 42, x: 20, y: 20, width: 40, height: 40, focused: false };
	const holder = { ...cover, id: "3", title: "Other foreground", x: 110, focused: true };
	const overlappingWindow = { ...cover, id: "4", title: "Transparent overlay" };
	const args = { ref: "e1", takeover: false };
	let hitRef = "e2";
	impl.axClick = async () => { throw new Error(wpfClickRefusal); };
	impl.axNode = async () => ({ x: 30, y: 30, width: 10, height: 10, enabled: true });
	impl.axElementAt = async () => ({ ref: hitRef, enabled: true, actions: ["press", "invoke"] });
	impl.axAttributes = async ref => ref === "e2" ? [] : [["NativeWindowHandle", ref === "e3" ? "I4(2)" : "I4(1)"]];
	impl.axParent = async ref => ref === "e2" ? { ref: "e3" } : null;
	const recovery = 'Window id 2 "TopMost cover" (Scratch, pid 42) covers the click point. Ask the user to move or close that window.';
	impl.listWindows = async () => [cover, target];
	await assert.rejects(start("element_click", args), { message: wpfBackgroundOnlyRefusal + recovery });
	impl.listWindows = async () => [overlappingWindow, cover, holder, { ...target, focused: false }];
	await assert.rejects(start("element_click", args), { message: wpfBackgroundOnlyRefusal +
		'Window id 2 "TopMost cover" (Scratch, pid 42) covers the click point. Ask the user to bring id 1 "WPF window" (Scratch, pid 5) to the foreground (and move or close the covering window if it stays on top).',
	});
	hitRef = undefined;
	await assert.rejects(start("element_click", args), { message: wpfBackgroundOnlyRefusal +
		'Window coverage could not be verified at the click point. Ask the user to bring id 1 "WPF window" (Scratch, pid 5) to the foreground.',
	});
	impl.listWindows = async () => [{ ...holder, focused: false }, target, cover];
	hitRef = "e1";
	await assert.rejects(start("element_click", args), { message: wpfBackgroundOnlyRefusal +
		"The target is now in the foreground. Retry this action once.",
	});
	assert.deepEqual(called("axElementAt"), Array.from({ length: 4 }, () => ["axElementAt", "desktop", 35, 35]));
	assert.deepEqual(called("axClick").map(call => call.at(-1).takeover), [false, false, false, false]);
});

test("#50 bringing a covered WPF window forward clears an ordinary foreground cover", async () => {
	const target = { id: "1", title: "WPF window", app: "Scratch", pid: 5, x: 10, y: 10, width: 100, height: 80 };
	const cover = { id: "2", title: "Scratch note", app: "Notepad", pid: 42, x: 20, y: 20, width: 40, height: 40 };
	let targetFocused = false;
	let presses = 0;
	impl.listWindows = async () => targetFocused ? [{ ...target, focused: true }, cover] : [{ ...cover, focused: true }, target];
	impl.axNode = async () => ({ ref: "e1", x: 30, y: 30, width: 10, height: 10, enabled: true, actions: ["press", "invoke"] });
	impl.axElementAt = async () => ({ ref: "e2" });
	impl.axAttributes = async () => [["NativeWindowHandle", "I4(2)"]];
	impl.axClick = async () => {
		if (!targetFocused) throw new Error(wpfClickRefusal);
		presses++;
	};
	const args = { ref: "e1", takeover: false };
	await assert.rejects(start("element_click", args), { message: wpfBackgroundOnlyRefusal +
		'Window id 2 "Scratch note" (Notepad, pid 42) covers the click point. Ask the user to bring id 1 "WPF window" (Scratch, pid 5) to the foreground.',
	});
	assert.equal(presses, 0);
	targetFocused = true;
	assert.match(await run("element_click", args), /^element_click: sent/);
	assert.equal(presses, 1);
	assert.deepEqual(called("axClick").map(call => call.at(-1).takeover), [false, false]);
});

test("#50 a focused WPF TextBlock directs the click to a verified clickable ancestor", async () => {
	const target = { id: "1", x: 10, y: 10, width: 100, height: 80, focused: true };
	const hit = { ref: "e1", role: "statictext", nativeRole: "Text", x: 30, y: 30, width: 10, height: 10, enabled: true };
	impl.listWindows = async () => [target];
	impl.axClick = async () => { throw new Error(wpfClickRefusal); };
	impl.axNode = async () => hit;
	impl.axElementAt = async () => hit;
	impl.axAttributes = async ref => [["NativeWindowHandle", ref === "e1" ? "I4(9)" : "I4(1)"]];
	impl.axParent = async () => ({ ref: "e2", role: "button", enabled: true, actions: ["press", "invoke"] });
	impl.axPerform = async () => undefined;
	await assert.rejects(start("element_click", { ref: "e1", takeover: false }), { message: wpfBackgroundOnlyRefusal +
		"The element at the click point has no UI Automation press action. Use element_press on its clickable ancestor e2.",
	});
	await run("element_press", { ref: "e2" });
	assert.deepEqual(called("axPerform").map(([, target, action]) => [target, action]), [["e2", "press"]]);
});

test("#50 a focused WPF click without an invokable ancestor can use permitted takeover", async () => {
	const hit = { ref: "e1", role: "statictext", nativeRole: "Text", x: 20, y: 20, width: 30, height: 20, enabled: true };
	impl.listWindows = async () => [{ id: "1", x: 0, y: 0, width: 100, height: 80, focused: true }];
	impl.axNode = async () => hit;
	impl.axElementAt = async () => hit;
	impl.axAttributes = async () => [["NativeWindowHandle", "I4(1)"]];
	impl.axParent = async () => null;
	impl.axClick = async (_ref, options) => {
		if (!options.takeover) throw new Error(wpfClickRefusal);
	};
	await assert.rejects(start("element_click", { ref: "e1", takeover: false }), { message: wpfBackgroundOnlyRefusal +
		"The element at the click point has no UI Automation press action. Retry the click with takeover: true.",
	});
	assert.match(await run("element_click", { ref: "e1", takeover: true }), /^element_click: sent/);
	assert.deepEqual(called("axClick").map(call => call.at(-1).takeover), [false, true]);
});

for (const [gesture, options] of [
	["right-click", { button: "right" }],
	["double-click", { count: 2 }],
	["Shift-click", { modifiers: ["shift"] }],
]) {
	test(`#50 an uncovered WPF ${gesture} asks for manual input`, async () => {
		impl.listWindows = async () => [{ id: "2", focused: true }, { id: "1", focused: false }];
		impl.axClick = async () => { throw new Error(wpfClickRefusal); };
		await assert.rejects(start("element_click", { ref: "e1", takeover: false, ...options }), { message: wpfBackgroundOnlyRefusal +
			"WPF background clicks support only a single unmodified left click. Ask the user to perform this gesture manually in the target window.",
		});
		assert.deepEqual(called("axClick"), [["axClick", "e1", { takeover: false, ...options }]]);
		assert.equal(called("axElementAt").length, 0);
	});
}

test("#50 a disabled WPF button asks the user to wait for it to become enabled", async () => {
	impl.listWindows = async () => [{ id: "2", focused: true }, { id: "1", focused: false }];
	impl.axNode = async () => ({ ref: "e1", role: "button", enabled: false });
	impl.axClick = async () => { throw new Error(wpfClickRefusal); };
	await assert.rejects(start("element_click", { ref: "e1", takeover: false }), { message: wpfBackgroundOnlyRefusal +
		"The target element is disabled. Wait for it to become enabled.",
	});
	assert.deepEqual(called("axClick"), [["axClick", "e1", { takeover: false }]]);
});

test("#50 a WPF background refusal still permits the default takeover route", async () => {
	impl.axClick = async (_ref, opts) => {
		if (!opts.takeover) throw new Error(wpfClickRefusal);
		return { focusReturn: { handedBack: true } };
	};
	assert.match(await run("element_click", { ref: "e1" }), /ran in takeover.*focus was handed back/);
	assert.deepEqual(called("axClick"), [["axClick", "e1", {}], ["axClick", "e1", { takeover: true, returnFocus: true }]]);
});

// ---------- #11: pointer input without a screenshot ----------
const win1 = { id: "1", pid: 10, app: "Excel", title: "Book1", x: 100, y: 50, width: 1000, height: 500 };
const halfFrame = { target: "1", width: 500, height: 250, sourceWidth: 1000, sourceHeight: 500, coordinateWidth: 500, coordinateHeight: 250, data: new Uint8Array() };

test("#50 a covered WPF coordinate click explains why it cannot use takeover", async () => {
	const holder = { id: "2", title: "Scratch note", app: "Notepad", pid: 42, focused: true };
	const target = { ...win1, title: "WPF button", app: "Scratch" };
	impl.listWindows = async () => [holder, target];
	impl.capture = async () => halfFrame;
	impl.click = async () => { throw new Error(wpfClickRefusal); };
	const args = { target: "1", x: 100, y: 50, frame: "window" };
	const recovery = 'Foreground is currently held by id 2 "Scratch note" (Notepad, pid 42). Ask the user to bring the target window to the foreground.';
	await assert.rejects(start("click", { ...args, takeover: false }), { message: wpfBackgroundOnlyRefusal + recovery });
	assert.deepEqual(called("click"), [["click", "1", 50, 25, { takeover: false }]]);
});

test("#50 a WPF coordinate click names the cover at the mapped point", async () => {
	const cover = { id: "3", title: "TopMost cover", app: "Scratch", pid: 43, x: 190, y: 90, width: 40, height: 40 };
	impl.listWindows = async () => [cover, { id: "2", focused: true }, win1];
	impl.capture = async () => halfFrame;
	impl.click = async () => { throw new Error(wpfClickRefusal); };
	impl.axElementAt = async () => ({ ref: "e3" });
	impl.axAttributes = async () => [["NativeWindowHandle", "I4(3)"]];
	const args = { target: "1", takeover: false };
	const recovery = 'Window id 3 "TopMost cover" (Scratch, pid 43) covers the click point. Ask the user to bring id 1 "Book1" (Excel, pid 10) to the foreground (and move or close the covering window if it stays on top).';
	await assert.rejects(start("click", { ...args, frame: "window", x: 100, y: 50 }), { message: wpfBackgroundOnlyRefusal + recovery });
	await assert.rejects(start("click", { ...args, x: 50, y: 25 }), { message: wpfBackgroundOnlyRefusal + recovery });
	assert.deepEqual(called("axElementAt"), [["axElementAt", "desktop", 200, 100], ["axElementAt", "desktop", 200, 100]]);
	assert.deepEqual(called("click"), [["click", "1", 50, 25, { takeover: false }], ["click", "1", 50, 25, { takeover: false }]]);
});

test("#50 dismissing an unlisted WPF popup only clears the click once the target has focus", async () => {
	const target = { ...win1, title: "WPF window", app: "Scratch" };
	const button = { ref: "e1", x: 190, y: 90, width: 20, height: 20, enabled: true, actions: ["press", "invoke"] };
	const popup = { ref: "e3", role: "window" };
	const holder = { id: "9", title: "Other foreground", focused: true };
	let popupOpen;
	let targetFocused;
	let otherForeground = false;
	let presses = 0;
	impl.listWindows = async () => [
		...(otherForeground ? [holder] : []),
		{ ...target, focused: targetFocused },
	];
	impl.capture = async () => halfFrame;
	impl.axNode = async () => button;
	impl.axElementAt = async () => popupOpen ? { ref: "e2", role: "statictext", title: "Persistent notice" } : button;
	impl.axAttributes = async ref => ref === "e2" ? [["NativeWindowHandle", "I4(0)"]]
		: ref === "e3" ? [["NativeWindowHandle", "I4(3)"], ["ClassName", "STRING(PopupHost)"]]
			: [["NativeWindowHandle", "I4(1)"]];
	impl.axParent = async ref => ref === "e2" ? popup : { ref: "e1", role: "window" };
	impl.axClick = impl.click = async () => {
		if (popupOpen) throw new Error(wpfClickRefusal);
		if (targetFocused !== true)
			throw new Error("BackgroundUnavailable: window 1 (HwndWrapper[Scratch (Preview).exe;;fixture]) can take foreground during UI Automation actions; no action was sent; use coordinate input instead");
		presses++;
	};
	const block = wpfBackgroundOnlyRefusal + 'Unlisted window id 3 "Persistent notice" (class "PopupHost") covers the click point. ';
	const dismiss = "Ask the user to dismiss the popup (for example, press Escape or click outside it).";
	const dismissAndFocus = 'Ask the user to dismiss the popup and then bring id 1 "WPF window" (Scratch, pid 10) to the foreground by clicking its title bar.';
	for (const [tool, args] of [
		["element_click", { ref: "e1", takeover: false }],
		["click", { target: "1", x: 100, y: 50, frame: "window", takeover: false }],
	]) {
		const before = presses;
		targetFocused = true;
		popupOpen = true;
		await assert.rejects(start(tool, args), { message: block + dismiss });
		popupOpen = false;
		assert.match(await run(tool, args), new RegExp(`^${tool}: sent`));

		popupOpen = true;
		targetFocused = false;
		await assert.rejects(start(tool, args), { message: block + dismissAndFocus });
		targetFocused = undefined;
		await assert.rejects(start(tool, args), { message: block + dismissAndFocus });
		otherForeground = true;
		await assert.rejects(start(tool, args), { message: block + dismissAndFocus });
		otherForeground = false;

		popupOpen = false;
		await assert.rejects(start(tool, args), /must be in the foreground for this UI Automation action\. No action was sent\./);
		assert.equal(presses, before + 1);
		targetFocused = true;
		assert.match(await run(tool, args), new RegExp(`^${tool}: sent`));
		assert.equal(presses, before + 2);
	}
});

test("#50 a WPF coordinate click on a disabled button gives the disabled recovery", async () => {
	impl.listWindows = async () => [{ id: "2", focused: true }, win1];
	impl.capture = async () => halfFrame;
	impl.click = async () => { throw new Error(wpfClickRefusal); };
	impl.axElementAt = async () => ({ ref: "e1", role: "button", enabled: false });
	impl.axAttributes = async () => [["NativeWindowHandle", "I4(1)"]];
	await assert.rejects(start("click", { target: "1", x: 100, y: 50, frame: "window", takeover: false }), {
		message: wpfBackgroundOnlyRefusal + "The target element is disabled. Wait for it to become enabled.",
	});
	assert.deepEqual(called("axElementAt"), [["axElementAt", "desktop", 200, 100]]);
	assert.deepEqual(called("click"), [["click", "1", 50, 25, { takeover: false }]]);
});

for (const [tool, args, method] of [
	["element_click", { ref: "e5" }, "axClick"],
	["click", { target: "1", x: 100, y: 50, frame: "window" }, "click"],
]) {
	test(`#39 ${tool} falls back to coordinate takeover when a visible WPF button's AX action is guarded`, async () => {
		impl.listWindows = async () => [{ ...win1, app: "Scratch (Preview)" }, { id: "2", pid: 42, title: "Scratch note", app: "Notepad", focused: true }];
		impl.capture = async () => halfFrame;
		const guard = "BackgroundUnavailable: window 1 (HwndWrapper[Scratch (Preview).exe;;fixture]) can take foreground during UI Automation actions; no action was sent; use coordinate input instead";
		let presses = 0;
		impl[method] = async (...nativeArgs) => {
			if (!nativeArgs.at(-1).takeover) throw new Error(guard);
			presses++;
			return { focusReturn: { handedBack: true } };
		};
		assert.match(await run(tool, args), /ran in takeover.*focus was handed back/);
		assert.equal(presses, 1);
		assert.deepEqual(called(method).map(call => call.at(-1).takeover), [undefined, true]);
		assert.equal(called(method).at(-1).at(-1).returnFocus, true);
		await assert.rejects(start(tool, { ...args, takeover: false }), /UI Automation action\. No action was sent\. This call selected background-only input\..*Notepad.*Ask the user/);
		assert.equal(presses, 1);
		assert.deepEqual(called(method).map(call => call.at(-1).takeover), [undefined, true, false]);
	});

	test(`#39 ${tool} falls back to real input when a Chromium click's AX action is guarded`, async () => {
		impl.listWindows = async () => [{ ...win1, app: "Chromium" }, { id: "2", pid: 42, title: "Scratch note", app: "Notepad", focused: true }];
		impl.capture = async () => halfFrame;
		let presses = 0;
		impl[method] = async (...nativeArgs) => {
			if (!nativeArgs.at(-1).takeover)
				throw new Error("BackgroundUnavailable: window 1 (Chrome_WidgetWin_1) can take foreground during UI Automation actions; no action was sent; use coordinate input instead");
			presses++;
		};
		assert.match(await run(tool, args), /^.*: sent\n.*ran in takeover because the background click's accessibility action requires the foreground/s);
		assert.equal(presses, 1);
		assert.deepEqual(called(method).map(call => call.at(-1).takeover), [undefined, true]);
	});
}

test("#11 frame: window maps window pixels into a silent capture's frame", async () => {
	impl.listWindows = async () => [win1];
	impl.capture = async () => halfFrame;
	impl.click = async () => ({});
	impl.drag = async () => ({});
	assert.match(await run("click", { target: "1", x: 100, y: 50, frame: "window" }), /^click: sent/);
	assert.deepEqual(called("click")[0].slice(1, 4), ["1", 50, 25]);
	await run("drag", { target: "window:1", path: [{ x: 0, y: 0 }, { x: 10, y: 400 }], frame: "window" });
	assert.deepEqual(called("drag")[0][2], [{ x: 0, y: 0 }, { x: 5, y: 200 }]);
	await assert.rejects(start("click", { target: "1", x: 1000, y: 1, frame: "window" }), /outside window 1 \(1000x500\); nothing was sent/);
	await assert.rejects(start("click", { target: "desktop", x: 1, y: 1, frame: "window" }), /needs a window id target/);
	assert.equal(called("click").length, 1);
});

test("#11 a missing frame error names the screenshot-free routes", async () => {
	impl.click = async () => {
		throw new Error("InvalidCoordinateFrame: no capture of '1' yet — take a screenshot of this target first");
	};
	await assert.rejects(start("click", { target: "1", x: 1, y: 1 }), /take a screenshot.*frame: "window".*element_click/);
});

test("#11 a covered element_click presses the element through accessibility instead", async () => {
	impl.axClick = async () => {
		throw new Error("InputFailed: pointer location is occluded or outside the exact target");
	};
	impl.axPerform = async () => {};
	assert.match(await run("element_click", { ref: "e5" }), /covered or outside its window, so the element was pressed through accessibility/);
	assert.deepEqual(called("axPerform")[0].slice(1, 3), ["e5", "press"]);
	await assert.rejects(start("element_click", { ref: "e5", button: "right" }), /occluded/);
	assert.equal(called("axPerform").length, 1);
});

// ---------- #9: an empty ax_find names the process's other windows ----------
test("#9 an empty ax_find lists the other windows of the target's process", async () => {
	impl.listWindows = async () => [main, dialog, { id: "3", pid: 99, app: "Other", title: "x" }];
	impl.axQuery = async () => [];
	const r = await start("ax_find", { target: "1", title: "Rename Sheet", role: "menuitem" });
	// Clients join the text items and parse them as JSON: that MUST still work.
	assert.deepEqual(JSON.parse(textOf(r)), []);
	const note = r.content.find(c => c.type === "resource")?.resource;
	assert.equal(note?.mimeType, "text/plain");
	assert.match(note.text, /^No match in window 1\..*other windows of this process: id 2 "All done".*Search those ids/s);
	assert.doesNotMatch(note.text, /id 3/);
	impl.listWindows = async () => [main];
	assert.equal(await run("ax_find", { target: "1", title: "Rename Sheet" }), "[]");
});

// ---------- #7: a background drag says it may have been ignored ----------
test("#7 a background drag reply says to rerun in takeover when nothing changed; a takeover drag does not", async () => {
	impl.drag = async () => ({});
	const path = [{ x: 1, y: 1 }, { x: 1, y: 9 }];
	assert.match(await run("drag", { target: "1", path }), /^drag: sent\nthe drag ran in the background;.*rerun it once with takeover: true/s);
	assert.doesNotMatch(await run("drag", { target: "1", path, takeover: true }), /ran in the background/);
	impl.drag = async (target, p, opts) => {
		if (!opts.takeover) throw new Error("BackgroundUnavailable: no background route; nothing was sent");
		return {};
	};
	assert.doesNotMatch(await run("drag", { target: "1", path }), /ran in the background/);
});

// ---------- #3 follow-up: a read-only timeout says nothing was sent ----------
test("#3 a read-only call's timeout says nothing was sent; an input call's says it may have been delivered", async () => {
	impl.axSnapshot = never;
	await assert.rejects(start("ax_tree", { target: "1" }), /cancelled\. It only reads, so nothing was sent\./);
	impl.axSetValue = never;
	await assert.rejects(start("element_set_value", { ref: "e1", value: "x" }), /cancelled\. Input may have been partly delivered/);
});

test("#5 a failed takeover in the set_value fallback does not suggest element_set_value again", async () => {
	impl.axSetValue = async () => {
		throw new Error('AxFailed: wrote 1 characters, but the field now reads ""');
	};
	impl.axKeyChord = async (ref, keys, opts) => {
		throw new Error(opts.takeover ? "InputFailed: cannot save the current foreground window" : "BackgroundUnavailable: needs focus; nothing was sent");
	};
	const failed = await start("element_set_value", { ref: "e4", value: "x" }).catch(e => e.message);
	assert.match(failed, /cannot save the current foreground window.*element_click.*type_text/s);
	assert.doesNotMatch(failed, /Use an AX route/);
});

// ---------- #2 follow-up: a dialog opened while focus was handed back ----------
test("#2 an input reply names a window of the target's process that it opened, also after focus was handed back", async () => {
	let open = false;
	impl.listWindows = async () => (open ? [main, { ...dialog, focused: false }] : [main]);
	impl.keyChord = async (target, keys, opts) => {
		if (!opts.takeover) throw new Error("BackgroundUnavailable: modifier chords need the foreground; nothing was sent");
		open = true;
		return { focusReturn: { handedBack: true } };
	};
	const reply = await run("press_keys", { target: "1", keys: "ctrl+h" });
	assert.match(reply, /focus was handed back.*\nit opened id 2 "All done" .*\(not in front now\)\. Act on that window id and do not repeat/s);
	open = false;
	impl.keyChord = async () => ({});
	assert.doesNotMatch(await run("press_keys", { target: "1", keys: "a" }), /it opened/);
});

// ---------- #5 follow-up: the fallback clicks the field and types to its window ----------
test("#5 the set_value fallback clicks the field and sends keystrokes to its window, not AX insertion", async () => {
	impl.listWindows = async () => [main];
	impl.axQuery = async () => [{ ref: "e4" }];
	impl.axSetValue = async () => {
		throw new Error('AxFailed: wrote 11 characters, but the field now reads "General"');
	};
	impl.axClick = async () => ({});
	impl.keyChord = async () => ({});
	impl.typeText = async () => ({});
	impl.axNode = async () => ({ value: "dd-mmm-yyyy" });
	await start("ax_find", { target: "1" });
	const reply = await run("element_set_value", { ref: "e4", value: "dd-mmm-yyyy" });
	assert.match(reply, /^value set on e4 by clicking it, selecting its text and typing/);
	assert.deepEqual(
		log.filter(c => ["axClick", "keyChord", "typeText", "axType", "axKeyChord"].includes(c[0])).map(c => c.slice(0, 3)),
		[["axClick", "e4", {}], ["keyChord", "1", ["ctrl", "a"]], ["typeText", "1", "dd-mmm-yyyy"]],
	);
});

// ---------- Item E: AX timeout names open sibling modals and attaches structured error ----------
test("E an AX timeout on a window with an open sibling modal names it and attaches structured metadata", async () => {
	impl.listWindows = async () => [main, dialog];
	await run("list_windows");
	impl.axQuery = never;
	const err = await start("ax_find", { target: "1", title: "Format Cell Font" }).catch(e => e);
	assert.match(err.message, /^Timeout: ax_find did not finish.*Other windows of this process are open.*id 2 "All done"/s);
	assert.equal(err.structured?.code, "Timeout");
	assert.equal(err.structured?.tool, "ax_find");
	assert.equal(err.structured?.recycled, true);
	assert.equal(err.structured?.siblingWindows?.length, 1);
	assert.equal(err.structured?.siblingWindows?.[0]?.id, "2");
});

test("E worker IPC preserves Uint8Array frames in capture and observe", async () => {
	const { createWorkerSession } = await import("../server/session.mjs");
	const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const { pathToFileURL } = await import("node:url");
	const dir = mkdtempSync(path.join(os.tmpdir(), "comp-worker-test-"));
	const addon = path.join(dir, "addon.mjs");
	writeFileSync(
		addon,
		`export const native = { DesktopSession: class {
			escapeStops = 0; capabilities = { capture: true, takeover: true }; screenState = "ok";
			setRunDeadline() {} cancel() {} close() {}
			capture() { return { data: new Uint8Array([137, 80, 78, 71]), width: 1, height: 1, mimeType: "image/png" }; }
			observe() { return { capture: { data: new Uint8Array([1, 2, 3, 4]), width: 1, height: 1, mimeType: "image/png" }, accessibility: { text: "- w", nodeCount: 1 } }; }
		} };\n`,
	);
	const prev = process.env.PAOTUI_TEST_ADDON;
	process.env.PAOTUI_TEST_ADDON = pathToFileURL(addon).href;
	const w = createWorkerSession();
	try {
		const cap = await w.capture("1", {});
		assert.ok(cap.data instanceof Uint8Array);
		assert.equal(Buffer.from(cap.data).toString("hex"), "89504e47");
		const obs = await w.observe("1", {});
		assert.ok(obs.capture.data instanceof Uint8Array);
		assert.equal(Buffer.from(obs.capture.data).toString("hex"), "01020304");
	} finally {
		await w.close();
		if (prev === undefined) delete process.env.PAOTUI_TEST_ADDON;
		else process.env.PAOTUI_TEST_ADDON = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("#60 a hung native worker reports Escape on the write that was stopped", async () => {
	const { createWorkerSession } = await import("../server/session.mjs");
	const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const { pathToFileURL } = await import("node:url");
	const dir = mkdtempSync(path.join(os.tmpdir(), "paotui-write-stop-"));
	const addon = path.join(dir, "addon.mjs");
	writeFileSync(addon, `export const native = { DesktopSession: class {
		escapeStops = 0;
		capabilities = { backend: "win32", takeover: true };
		value = "before";
		setRunDeadline() {} cancel() {} close() {}
		axAttributes() { return [["FrameworkId", "STRING(Chrome)"]]; }
		axNode() { return { ref: "e1", role: "textfield", enabled: true, value: this.value }; }
		async axSetValue(_ref, value) {
			if (value === "hang") {
				this.escapeStops++;
				await new Promise(() => {});
			}
			this.value = value;
		}
	} };`);
	const previous = process.env.PAOTUI_TEST_ADDON;
	process.env.PAOTUI_TEST_ADDON = pathToFileURL(addon).href;
	const workers = [createWorkerSession(), createWorkerSession()];
	const [first, replacement] = workers;
	try {
		await Promise.all(workers.map(worker => worker.ready));
		let next = 0;
		useNative({ DesktopSession: class { constructor(options) { return options.advisoryVerification === false ? new FakeSession(options) : workers[next++]; } } });
		await assert.rejects(start("element_set_value", { ref: "e1", value: "hang" }),
			/UserStopped: .*The value write may have applied\./);
		assert.equal(first.escapeStops, 1);
		await assert.rejects(start("element_set_value", { ref: "e1", value: "next" }), /ValueUnconfirmed:/);
		assert.equal((await replacement.axNode("e1")).value, "next");
	} finally {
		await shutdown(10);
		await Promise.all(workers.map(worker => worker.close()));
		useNative(fakeNative);
		if (previous === undefined) delete process.env.PAOTUI_TEST_ADDON;
		else process.env.PAOTUI_TEST_ADDON = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------- Round 5: Item F (RefEdit End+Shift+Home+Backspace) and Item G (value query retry) ----------
test("F element_set_value retries with End+Shift+Home+Backspace when Ctrl+A appends", async () => {
	impl.listWindows = async () => [main];
	impl.axQuery = async () => [{ ref: "e4" }];
	impl.axSetValue = async () => {
		throw new Error('AxFailed: wrote 5 characters, but the field now reads "a,b"');
	};
	let field = "a,b";
	let selected = false;
	impl.axClick = async () => ({});
	impl.keyChord = async (target, keys) => {
		if (keys.join("+") === "shift+home") selected = true;
		if (keys.join("+") === "backspace" && selected) {
			field = "";
			selected = false;
		}
		return {};
	};
	impl.typeText = async (target, text) => {
		field += text;
		return {};
	};
	impl.axNode = async () => ({ value: field });
	await start("ax_find", { target: "1" });
	const reply = await run("element_set_value", { ref: "e4", value: "p0,q0" });
	assert.match(reply, /^value set on e4 by clicking it, selecting its text and typing/);
	assert.equal(field, "p0,q0");
});

test("G ax_find with value retries once when the first query returns empty", async () => {
	let calls = 0;
	impl.axQuery = async () => (++calls === 1 ? [] : [{ ref: "e1", value: "Bold" }]);
	const found = JSON.parse(await run("ax_find", { target: "1", value: "Bold", limit: 1 }));
	assert.equal(calls, 2);
	assert.equal(found[0]?.value, "Bold");
});

test("turn 6 a value miss outside a spreadsheet grid walks the tree once, not twice", async () => {
	impl.listWindows = async () => [
		{ id: "1", pid: 5, app: "Microsoft Excel", title: "Book1 - Excel" },
		{ id: "2", pid: 6, app: "Windows PowerShell 5.1", title: "Form" },
	];
	let calls = 0;
	impl.axQuery = async () => (calls++, []);
	assert.equal(await run("ax_find", { target: "2", value: "NoSuchValue" }), "[]");
	assert.equal(calls, 1);
	calls = 0;
	await run("ax_find", { target: "1", value: "NoSuchValue" });
	assert.equal(calls, 2);
	calls = 0;
	await run("ax_find", { target: "2", title: "NoSuchTitle" });
	assert.equal(calls, 1);
	impl.listWindows = async () => [{ id: "3", pid: 7, app: "Google Chrome", title: "Budget - Google Sheets - Google Chrome" }];
	calls = 0;
	await run("ax_find", { target: "3", value: "NoSuchValue" });
	assert.equal(calls, 2);
});

test("turn 10 ax_find within a container walks only that subtree and matches like the window query", async () => {
	const tree = {
		e5: [
			{ ref: "e6", role: "button", title: "Save", childCount: 0 },
			{ ref: "e7", role: "group", title: "Inner", childCount: 1 },
		],
		e7: [{ ref: "e8", role: "textfield", nativeRole: "Edit", title: "Name", value: "Ada Lovelace", childCount: 0 }],
	};
	impl.axChildren = async ref => tree[ref] ?? [];
	impl.axQuery = async () => {
		throw new Error("window query must not run");
	};
	assert.deepEqual(JSON.parse(await run("ax_find", { target: "1", within: "e5", role: "button" })).map(n => n.ref), ["e6"]);
	assert.deepEqual(JSON.parse(await run("ax_find", { target: "1", within: "e5", value: "lovelace" })).map(n => n.ref), ["e8"]);
	assert.deepEqual(JSON.parse(await run("ax_find", { target: "1", within: "e5", role: "edit", title: "Name", exact: true })).map(n => n.ref), ["e8"]);
	assert.equal(await run("ax_find", { target: "1", within: "e5", title: "Missing" }), "[]");
	assert.deepEqual(called("axChildren").map(c => c[1]).slice(0, 2), ["e5", "e7"]);
});

test("#94 scoped queries count shared and cyclic refs once without merging equal labels", async () => {
	const duplicate = { ref: "e2", role: "button", title: "Open", childCount: 1 };
	const other = { ...duplicate, ref: "e4", childCount: 0 };
	const root = { ref: "e1", role: "group", childCount: 2 };
	const branch = { ref: "e3", role: "group", childCount: 2 };
	const children = { e1: [duplicate, branch], e2: [root], e3: [duplicate, other] };
	impl.axChildren = async ref => children[ref];
	const query = { target: "1", within: root.ref, role: "button", limit: 2 };
	assert.deepEqual(JSON.parse(await run("ax_find", query)), [duplicate, other]);
	assert.deepEqual(called("axChildren").map(([, ref]) => ref), ["e1", "e2", "e3"]);
});

test("#95 scoped role filters separate tab, table and tabgroup even with a small limit", async () => {
	const nodes = [
		{ ref: "e2", role: "table", nativeRole: "DataGrid" },
		{ ref: "e3", role: "tabgroup", nativeRole: "Tab" },
		{ ref: "e4", role: "tab", nativeRole: "TabItem" },
		{ ref: "e5", role: "tab", nativeRole: "TabItem" },
		{ ref: "e6", role: "radiobutton", nativeRole: "RadioButton" },
	];
	impl.axChildren = async () => nodes;
	const q = { target: "1", within: "e1", limit: 1 };
	for (const [role, expected] of [
		["tab", 2], ["Tab Item", 2], ["table", 0], ["Data_Grid", 0],
		["tabgroup", 1], ["Radio", 4], ["radio-button", 4],
	]) {
		assert.deepEqual(JSON.parse(await run("ax_find", { ...q, role })), [nodes[expected]], role);
	}
	for (const role of ["ta", " -_ "])
		assert.deepEqual(JSON.parse(await run("ax_find", { ...q, role })), [], role);
	assert.deepEqual(JSON.parse(await run("ax_find", { ...q, limit: 0 })), []);
});

test("turn 11 a slow whole-window ax_find suggests within; a fast one or a within search does not", async () => {
	impl.listWindows = async () => [{ id: "1", pid: 5, app: "App", title: "Doc" }];
	impl.axQuery = async () => (await sleep(90), [{ ref: "e1", role: "button", title: "OK" }]);
	const slow = await start("ax_find", { target: "1", title: "OK" });
	assert.equal(JSON.parse(slow.content[0].text)[0].ref, "e1");
	assert.match(slow.content[1].resource.text, /read the whole window \(\d+ ms\)\. Pass within/);
	impl.axQuery = async () => [{ ref: "e1", role: "button", title: "OK" }];
	assert.equal((await start("ax_find", { target: "1", title: "OK" })).content.length, 1);
	impl.axChildren = async () => (await sleep(90), [{ ref: "e2", role: "button", title: "OK", childCount: 0 }]);
	assert.equal((await start("ax_find", { target: "1", within: "e9", title: "OK" })).content.length, 1);
});

// ---------- K: an unknown window id names the open windows ----------
test("K a WindowNotFound error lists the open windows by app, focused app first", async () => {
	const notepad = { id: "7", pid: 20, app: "Notepad", title: "notes.txt", focused: false };
	impl.listWindows = async () => [notepad, main, dialog];
	impl.capture = async () => {
		throw new Error("WindowNotFound: target window '999' was not found; refresh windows()");
	};
	const err = await start("screenshot", { target: "999" }).then(() => assert.fail("no error"), e => e);
	assert.match(err.message, /^WindowNotFound: target window '999' was not found/);
	assert.match(err.message, /Open windows \(id "title"\) by app:\n- Excel: 2 "All done", 1 "Book1"\n- Notepad: 7 "notes.txt"\nUse one of these ids/);
	// Other errors get no list.
	impl.capture = async () => {
		throw new Error("CaptureFailed: boom");
	};
	await assert.rejects(start("screenshot", { target: "1" }), e => e.message === "CaptureFailed: boom");
	// A list that cannot be read keeps the original error unchanged.
	impl.listWindows = async () => {
		throw new Error("list broke");
	};
	impl.capture = async () => {
		throw new Error("WindowNotFound: window '999' was not found");
	};
	await assert.rejects(start("screenshot", { target: "999" }), e => e.message === "WindowNotFound: window '999' was not found");
});

test("K the window-miss list caps apps, windows per app and title length, titled windows first", () => {
	const wins = [{ id: "u", app: "A", title: "" }];
	for (let i = 0; i < 4; i++) wins.push({ id: `a${i}`, app: "A", title: `t${i}` });
	wins.push({ id: "long", app: "B", title: "x".repeat(200) });
	for (let i = 0; i < 12; i++) wins.push({ id: `z${i}`, app: `Z${String(i).padStart(2, "0")}`, title: "w" });
	const text = describeWindowMiss(wins);
	assert.match(text, /- A: a0 "t0", a1 "t1", a2 "t2", 2 more\n/);
	assert.match(text, new RegExp(`- B: long "${"x".repeat(79)}…"`));
	assert.match(text, /- 2 more apps with 2 windows\n/);
	assert.equal(describeWindowMiss([]), "No windows are open.");
});

test("K a screenshot of a locked session names its causes on Windows and says the frame confirms nothing", async () => {
	impl.capture = async () => ({ target: "1", width: 2, height: 2, sourceWidth: 2, sourceHeight: 2, coordinateWidth: 2, coordinateHeight: 2, screenLocked: true, data: new Uint8Array() });
	const reply = await run("screenshot", { target: "1" });
	assert.match(reply, /screenLocked: Windows reports a locked or disconnected session, or a secure desktop such as the UAC prompt\. This frame does not show/);
	impl.capture = async () => ({ target: "1", width: 2, height: 2, sourceWidth: 2, sourceHeight: 2, coordinateWidth: 2, coordinateHeight: 2, data: new Uint8Array() });
	assert.doesNotMatch(await run("screenshot", { target: "1" }), /screenLocked/);
});

test("K the window-miss list puts the focused window first, names an unknown focused app first, and says 1 window", () => {
	const wins = [1, 2, 3, 4].map(i => ({ id: `a${i}`, app: "A", title: `t${i}`, focused: i === 4 }));
	assert.match(describeWindowMiss(wins), /- A: a4 "t4", a1 "t1", a2 "t2", 1 more\n/);
	const odd = [{ id: "b", app: "B", title: "b" }, { id: "n", app: "", title: "n", focused: true }];
	assert.match(describeWindowMiss(odd), /by app:\n- unknown app: n "n"\n- B:/);
	const many = Array.from({ length: 13 }, (_, i) => ({ id: `z${i}`, app: `Z${String(i).padStart(2, "0")}`, title: "w" }));
	assert.match(describeWindowMiss(many), /- 1 more app with 1 window\n/);
});

test("K on a locked screen the window-miss list says it may be incomplete, never that no windows are open", async () => {
	assert.match(describeWindowMiss([], { locked: true }), /^No windows are listed\. The screen is locked/);
	impl.listWindows = async () => [main];
	impl.capture = async () => {
		throw new Error("WindowNotFound: target window '9' was not found (the screen is locked)");
	};
	const err = await start("screenshot", { target: "9" }).then(() => assert.fail("no error"), e => e);
	assert.match(err.message, /\(the screen is locked\)\nThe screen is locked, so the window list may be incomplete.*\nOpen windows/s);
});

test("K a WindowNotFound near the deadline keeps the session while the window list is read", async () => {
	impl.listWindows = async () => {
		await sleep(400);
		return [main];
	};
	impl.axSnapshot = async () => {
		await sleep(100);
		throw new Error("WindowNotFound: window '9' was not found");
	};
	const err = await start("ax_tree", { target: "9" }).then(() => assert.fail("no error"), e => e);
	assert.match(err.message, /^WindowNotFound: window '9' was not found\nOpen windows/);
	assert.doesNotMatch(err.message, /recycled/);
	assert.equal(sessions.filter(x => x.closed).length, 0);
});

function deltaFrame(target, { width = 100, height = 80, sourceWidth = width, scale = 1, paint = () => {} } = {}) {
	const rgba = Buffer.alloc(width * height * 4, 255);
	rgba[0] = 0; // A stable nonuniform pixel keeps this on the native window capture path.
	paint(rgba, width);
	return {
		target, width, height, sourceWidth, sourceHeight: height, coordinateWidth: width, coordinateHeight: height,
		displays: [{ id: target, width: sourceWidth, height, scale, pixelWidth: width, pixelHeight: height }],
		data: encodePng({ width, height, rgba }),
	};
}

const pngOf = reply => {
	const data = reply.content.find(item => item.type === "image")?.data;
	return data && decodePng(Buffer.from(data, "base64"));
};

const captionOf = reply => textOf(reply).split("\n").find(line => line.startsWith("Caption: "));

test("#26 full screenshots and observe increment frame ids per target and supersede only usable full frames", async () => {
	let covered = false;
	impl.listWindows = async () => [{ id: 2601, title: "Example\nEditor" }, { id: "2602", title: "Other" }];
	impl.capture = async target => ({ ...deltaFrame(target), covered });
	impl.observe = async target => ({ capture: await impl.capture(target), accessibility: { text: "- window" } });
	const shot = target => start("screenshot", { target });
	assert.equal(captionOf(await shot("window:2601")), 'Caption: 2601 "Example Editor" 100x80 full; frame: f1; supersedes: none');
	assert.equal(captionOf(await shot("2602")), 'Caption: 2602 "Other" 100x80 full; frame: f1; supersedes: none');
	covered = true;
	assert.equal(captionOf(await shot("2601")), 'Caption: 2601 "Example Editor" 100x80 full (covered); frame: f2; supersedes: none');
	covered = false;
	const observed = await start("observe", { target: "2601" });
	assert.equal(captionOf(observed), 'Caption: 2601 "Example Editor" 100x80 full; frame: f3; supersedes: f1');
	await start("reset_session");
	assert.equal(captionOf(await shot("2601")), 'Caption: 2601 "Example Editor" 100x80 full; frame: f4; supersedes: none');
});

test("#26 a partially occluded blank keeps the previous usable frame as the delta baseline", async () => {
	const target = "2604";
	const window = { id: target, title: "Editor", x: 10, y: 10, width: 100, height: 80 };
	const cover = { id: "2605", title: "Overlay", x: 20, y: 20, width: 10, height: 10 };
	const display = { id: "1", x: 0, y: 0, width: 120, height: 100 };
	let occluded = false;
	impl.listWindows = async () => occluded ? [cover, window] : [window];
	impl.listDisplays = async () => [display];
	impl.capture = async id => {
		if (id === "display:1") return deltaFrame(id, display);
		return deltaFrame(id, { paint: occluded ? rgba => rgba.fill(255) : undefined });
	};
	const shot = options => start("screenshot", { target, ...options });
	assert.match(captionOf(await shot()), /full; frame: f1; supersedes: none$/);
	occluded = true;
	const blank = await shot();
	assert.match(textOf(blank), /Other windows cover part of it.*Overlay/);
	assert.match(captionOf(blank), /full \(blank-uncertain\); frame: f2; supersedes: none$/);
	const uncertain = await shot({ changes: true });
	assert.doesNotMatch(textOf(uncertain), /^no change/);
	assert.match(captionOf(uncertain), /full \(blank-uncertain\); frame: f3; supersedes: none$/);
	occluded = false;
	assert.match(captionOf(await shot({ changes: true })), /no change; base: f1; supersedes: none$/);
	assert.match(captionOf(await shot()), /full; frame: f4; supersedes: f1$/);
});

test("#26 zoom, changes and no change captions retain the full frame id", async () => {
	const target = "2603";
	const region = { x: 4, y: 6, width: 20, height: 10 };
	let paint;
	impl.listWindows = async () => [{ id: target, title: 'Long "title" ' + "😀".repeat(140) }];
	impl.capture = async id => deltaFrame(id, { paint });
	impl.captureRegion = async id => ({ ...deltaFrame(id, { width: 30, height: 15 }), region });
	const shot = options => start("screenshot", { target, ...options });
	const full = captionOf(await shot());
	assert(full.length < 200);
	assert.match(full, /^Caption: 2603 "Long 'title' (?:😀)+…" 100x80 full; frame: f1; supersedes: none$/u);
	assert.match(captionOf(await shot({ region })), /30x15 zoom 20x10@4,6; base: f1; supersedes: none$/);
	const unchanged = await shot({ changes: true });
	assert.equal(pngOf(unchanged), undefined);
	assert.match(captionOf(unchanged), /100x80 no change; base: f1; supersedes: none$/);
	paint = rgba => { rgba[(20 * 100 + 33) * 4] = 1; };
	assert.match(captionOf(await shot({ changes: true })), /100x80 changes 9x9@29,16; base: f1; supersedes: none$/);
	assert.match(captionOf(await shot()), /100x80 full; frame: f2; supersedes: f1$/);
});

test("#25 screenshot, zoom, changes, observe and clipboard report delivered image cost", async () => {
	let paint;
	impl.capture = async target => deltaFrame(target, { paint });
	impl.captureRegion = async target => ({ ...deltaFrame(target, { width: 30, height: 20 }), coordinateWidth: 100, coordinateHeight: 80 });
	impl.observe = async target => ({ capture: deltaFrame(target), accessibility: { text: "- window" } });
	impl.readImageFromClipboard = async () => ({ data: deltaFrame("clipboard").data, mimeType: "image/png" });
	assert.match(await run("screenshot", { target: "7", detail: "low" }), /≈11 tokens \(100×80/);
	assert.deepEqual(called("capture").at(-1)[2], { maxWidth: 1024, maxHeight: 576 });
	assert.doesNotMatch(await run("screenshot", { target: "7", changes: true }), /estimate/);
	assert.deepEqual(called("capture").at(-1)[2], { maxWidth: 1024, maxHeight: 576 });
	paint = rgba => { rgba[(20 * 100 + 33) * 4] = 1; };
	assert.match(await run("screenshot", { target: "7", changes: true }), /≈1 token \(9×9/);
	assert.match(await run("screenshot", { target: "7", region: { x: 4, y: 4, width: 20, height: 10 }, detail: "low" }),
		/input coordinate frame 100x80[\s\S]*≈1 token \(30×20/);
	assert.match(await run("observe", { target: "7", detail: "low" }), /≈11 tokens \(100×80/);
	assert.deepEqual(called("observe").at(-1)[2], { maxWidth: 1024, maxHeight: 576 });
	const clipboard = await start("clipboard_read", { image: true });
	assert.match(textOf(clipboard), /≈11 tokens \(100×80/);
	assert.equal(captionOf(clipboard), "Caption: clipboard 100x80 full image; supersedes: none");
	await assert.rejects(start("screenshot", { target: "7", detail: "tiny" }), /detail must be/);
});

test("#25 low screenshot and window-coordinate click keep the input frame and delta baseline", async () => {
	impl.listWindows = async () => [{ ...win1, id: "7", width: 200, height: 80 }];
	let paint;
	impl.capture = async target => deltaFrame(target, { sourceWidth: 200, paint });
	impl.click = async () => { paint = rgba => { rgba[(20 * 100 + 33) * 4] = 0; }; };
	await start("screenshot", { target: "7", detail: "low" });
	await start("click", { target: "window:7", frame: "window", x: 80, y: 10 });
	assert.deepEqual(called("click")[0].slice(1, 4), ["7", 40, 10]);
	assert.equal(called("capture").length, 1, "window input reuses the existing frame");
	const changes = await start("screenshot", { target: "7", changes: true });
	assert.match(textOf(changes), /^changes 7 .*input coordinate frame 100x80/);
	assert.equal(pngOf(changes).width, 9);
	assert.deepEqual(called("capture").map(call => call[2]), [
		{ maxWidth: 1024, maxHeight: 576 }, { maxWidth: 1024, maxHeight: 576 },
	]);
});

test("#25 a window resize refreshes the input frame with its existing custom caps", async () => {
	let width = 200;
	impl.listWindows = async () => [{ ...win1, id: "7", width, height: 80 }];
	impl.capture = async target => deltaFrame(target, { sourceWidth: width });
	impl.click = async () => ({});
	const options = { maxWidth: 420, maxHeight: 230 };
	await start("screenshot", { target: "7", ...options });
	width = 240;
	await start("click", { target: "7", frame: "window", x: 120, y: 40 });
	assert.deepEqual(called("click")[0].slice(1, 4), ["7", 50, 40]);
	assert.deepEqual(called("capture")[1][2], options);
	assert.match(await run("screenshot", { target: "7", changes: true }), /size, scale, or display layout changed/);
});

test("#25 window input without a frame uses the last requested caps", async () => {
	impl.listWindows = async () => [win1];
	impl.capture = async () => { throw new Error("CaptureFailed: test"); };
	const options = { maxWidth: 460, maxHeight: 240 };
	await assert.rejects(start("screenshot", { target: "1", ...options }), /CaptureFailed/);
	impl.capture = async () => halfFrame;
	impl.click = async () => ({});
	await start("click", { target: "1", frame: "window", x: 50, y: 10 });
	assert.deepEqual(called("capture")[1][2], options);
});

test("#23 an unchanged frame returns no image even with noise within tolerance", async () => {
	let paint;
	impl.capture = async target => deltaFrame(target, { paint });
	await start("screenshot", { target: "7", maxWidth: 100, maxHeight: 80 });
	paint = rgba => { rgba[8] = 253; };
	const delta = await start("screenshot", { target: "window:7", changes: true });
	assert.match(textOf(delta), /^no change for 7; input coordinate frame 100x80/);
	assert.equal(pngOf(delta), undefined);
	assert.deepEqual(called("capture").map(entry => entry[2]), [
		{ maxWidth: 100, maxHeight: 80 }, { maxWidth: 100, maxHeight: 80 },
	]);
	assert.equal(sessions.length, 2);
});

test("#23 a small RGBA change returns a padded crop relative to the same full frame", async () => {
	let paint;
	impl.capture = async target => deltaFrame(target, { paint });
	await start("screenshot", { target: "7" });
	paint = (rgba, width) => { rgba[(20 * width + 33) * 4 + 3] = 150; };
	for (let i = 0; i < 2; i++) {
		const delta = await start("screenshot", { target: "7", changes: true });
		assert.match(textOf(delta), /{"x":29,"y":16,"width":9,"height":9}; input coordinate frame 100x80/);
		const png = pngOf(delta);
		assert.equal(png.width, 9);
		assert.equal(png.height, 9);
		assert.equal(png.rgba[(4 * 9 + 4) * 4 + 3], 150);
	}
	assert.equal(called("capture").length, 3);
});

test("a changed window screenshot inflates the baseline and comparison once each", async () => {
	let paint;
	impl.capture = async target => deltaFrame(target, { paint });
	await start("screenshot", { target: "7" });
	paint = (rgba, width) => { rgba[(20 * width + 33) * 4 + 3] = 150; };

	const inflate = zlib.inflateSync;
	let inflations = 0;
	zlib.inflateSync = (...args) => {
		inflations++;
		return inflate(...args);
	};
	syncBuiltinESMExports();
	let delta;
	try {
		delta = await start("screenshot", { target: "7", changes: true });
	} finally {
		zlib.inflateSync = inflate;
		syncBuiltinESMExports();
	}
	assert.match(textOf(delta), /^changes 7 /);
	assert.equal(inflations, 2);
});

test("#23 a large change returns a full frame and replaces the baseline", async () => {
	let paint;
	impl.capture = async target => deltaFrame(target, { paint });
	await start("screenshot", { target: "7" });
	paint = rgba => { rgba.fill(0); rgba[4] = 255; };
	const full = await start("screenshot", { target: "7", changes: true });
	assert.match(textOf(full), /changed region covers most/);
	assert.equal(pngOf(full).width, 100);
	assert.match(await run("screenshot", { target: "7", changes: true }), /^no change/);
});

test("#23 changed size or scale resets the full frame", async () => {
	let options = {};
	impl.capture = async target => deltaFrame(target, options);
	await start("screenshot", { target: "7" });
	options = { width: 96 };
	const resized = await start("screenshot", { target: "7", changes: true });
	assert.match(textOf(resized), /size, scale, or display layout changed/);
	assert.equal(pngOf(resized).width, 96);
	options.scale = 1.25;
	assert.match(await run("screenshot", { target: "7", changes: true }), /size, scale, or display layout changed/);
	assert.match(await run("screenshot", { target: "7", changes: true }), /^no change/);
});

test("#23 no earlier full frame for this target returns a new full baseline", async () => {
	impl.capture = async target => deltaFrame(target);
	await start("screenshot", { target: "7" });
	const initial = await start("screenshot", { target: "8", changes: true });
	assert.match(textOf(initial), /No earlier full frame for this target/i);
	assert.equal(pngOf(initial).width, 100);
	assert.match(await run("screenshot", { target: "8", changes: true }), /^no change/);
	await start("reset_session");
	assert.match(await run("screenshot", { target: "8", changes: true }), /No earlier full frame/);
});

test("#23 observe seeds a baseline and region cannot be requested with changes", async () => {
	impl.observe = async target => ({ capture: deltaFrame(target), accessibility: { text: "- window" } });
	impl.capture = async target => deltaFrame(target);
	await start("observe", { target: "7" });
	assert.match(await run("screenshot", { target: "7", changes: true }), /^no change/);
	await assert.rejects(start("screenshot", {
		target: "7", changes: true, region: { x: 0, y: 0, width: 10, height: 10 },
	}), /changes and region cannot be combined/);
});

async function geckoClickFixture(initialFront) {
	await chromiumClickFixture(initialFront);
	const root = { ref: "e10", role: "window" };
	impl.axParent = async ref => ref === root.ref ? null : root;
	impl.axAttributes = async ref => ref === root.ref
		? [["NativeWindowHandle", "I4(1)"], ["ProcessId", "I4(51)"]]
		: [["FrameworkId", "STRING(Gecko)"]];
}

test("#54 Gecko background clicks prefer a checked point and warn when only a covering child is available", async () => {
	await geckoClickFixture();
	const row = { ...webButton, role: "listitem" };
	const child = { ref: "e3", role: "button", enabled: true, actions: ["press"] };
	impl.axNode = async () => row;
	impl.axElementAt = async (_scope, x) => x === 150 ? row : child;
	assert.match(await run("element_click", { ref: row.ref, takeover: false }), /^element_click: sent/);
	assert.deepEqual(called("click"), [["click", "1", 25, 28, { takeover: false }]]);

	impl.axElementAt = async () => child;
	for (const takeover of [false, true]) {
		assert.match(await run("element_click", { ref: row.ref, takeover }), /No checked pointer point.*using the centre/);
	}
	assert.equal(called("click").length, 3);
	assert.equal(called("axClick").length, 0);
	assert.equal(called("axPerform").length, 0);
});

test("Gecko group clicks avoid an actionable child image in both pointer modes", async () => {
	await geckoClickFixture();
	const group = { ...webButton, role: "group", actions: ["press", "invoke"] };
	const image = { ref: "e5", role: "image", enabled: true, actions: ["press", "invoke"] };
	const parent = impl.axParent;
	const attributes = impl.axAttributes;
	let full = false;
	impl.axNode = async () => group;
	impl.axParent = async ref => ref === image.ref ? group : parent(ref);
	impl.axAttributes = async ref => [
		...await attributes(ref),
		["IsKeyboardFocusable", ref === image.ref ? "BOOL(false)" : "BOOL(true)"],
		["AriaRole", ref === group.ref ? "STRING(group)" : "STRING(image)"],
	];
	impl.axElementAt = async (_scope, x) => full || x >= 174 ? image : group;
	impl.axPerform = async () => undefined;

	for (const takeover of [false, true])
		assert.match(await run("element_click", { ref: group.ref, takeover }), /^element_click: sent/);
	const clicks = [
		["click", "1", 25, 28, { takeover: false }],
		["click", "1", 25, 28, { takeover: true }],
	];
	assert.deepEqual(called("click"), clicks);

	full = true;
	for (const takeover of [false, true])
		assert.match(await run("element_click", { ref: group.ref, takeover }), /No checked pointer point.*using the centre/);
	assert.equal(called("click").length, clicks.length + 2);
	assert.equal(called("axClick").length, 0);
	assert.equal(called("axPerform").length, 0);

	await impl.raiseWindow("1");
	await run("element_press", { ref: group.ref });
	assert.deepEqual(called("axPerform").map(([, target, action]) => [target, action]), [[group.ref, "press"]]);
});

test("#55 disabled Gecko elements cannot dispatch pointer input or invoke UI Automation", async () => {
	await geckoClickFixture();
	const attributes = impl.axAttributes;
	impl.axAttributes = async ref => [...await attributes(ref), ["IsEnabled", "BOOL(false)"]];
	for (const [name, args] of [
		["element_click", { ref: "e1", takeover: false }],
		["element_click", { ref: "e1", takeover: true }],
		["element_press", { ref: "e1" }],
	]) {
		await assert.rejects(start(name, args), { message: "InputFailed: the Gecko element is disabled. Wait for it to become enabled." });
	}
	for (const method of ["click", "axClick", "axPerform", "raiseWindow"])
		assert.equal(called(method).length, 0, method);
});

test("#57 Gecko readback confirms a late accessibility write without replaying it", async () => {
	await geckoClickFixture();
	let written = false;
	let staleRead = true;
	impl.axNode = async () => {
		const node = { ...webButton, role: "textfield", value: written && !staleRead ? "New" : "old" };
		if (written) staleRead = false;
		return node;
	};
	impl.axSetValue = async () => {
		written = true;
		throw new Error('AxFailed: wrote 3 characters, but the field now reads "old"');
	};
	assert.match(await run("element_set_value", { ref: "e1", value: "New" }), /^value set on e1; verified with accessibility\b/);
	assert.deepEqual(called("axSetValue"), [["axSetValue", "e1", "New"]]);
	for (const method of ["axClick", "click", "keyChord", "typeText"])
		assert.equal(called(method).length, 0, method);
});

test("#57 a timed-out Gecko write tells the caller to inspect before retrying", async () => {
	await geckoClickFixture();
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: "old" });
	impl.axSetValue = never;
	await assert.rejects(start("element_set_value", { ref: "e1", value: "New" }),
		/^Error: ValueUnconfirmed: the Gecko accessibility write did not finish before the worker deadline\..*The write may have landed\. Re-read the intended field before retrying\.$/);
	assert.equal(called("axSetValue").length, 1);
	assert.equal(called("typeText").length, 0);
});

async function chromiumValueFixture(t, finish, stop = () => {}) {
	await chromiumClickFixture("1");
	const id = "ARRAY(42, 1, 2)";
	impl.axAttributes = async () => [...webAttributes, ["RuntimeId", id],
		["NativeWindowHandle", "I4(1)"], ["ProcessId", "I4(51)"]];
	return t.mock.method(win32Values, "watch", (window, runtimeId, value) => {
		assert.equal(window.id, webWindow.id);
		assert.equal(window.pid, webWindow.pid);
		assert.equal(runtimeId, id);
		return { ready: Promise.resolve(true), finish: async () => finish(value), stop };
	});
}

test("an optional Chromium ownership timeout does not veto or repeat its value write", async () => {
	await chromiumClickFixture("1");
	let actual = "old";
	impl.axAttributes = async () => [...webAttributes, ["RuntimeId", "ARRAY(42, 1, 2)"]];
	impl.axParent = async () => { throw new Error("Timeout: optional ownership observation timed out"); };
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: actual });
	impl.axSetValue = async (_ref, value) => { actual = value; };
	await assert.rejects(start("element_set_value", { ref: "e1", value: "New" }), error => {
		assert.match(error.message, /^ValueUnconfirmed:/);
		assert.match(error.structured.verificationWarnings.join("\n"), /Optional Chromium value observation timed out/);
		return true;
	});
	assert.equal(actual, "New");
	assert.deepEqual(called("axSetValue"), [["axSetValue", "e1", "New"]]);
});

const rendererUnconfirmed = /ValueUnconfirmed: UI Automation could not establish that the Chromium renderer responded after the write attempt(?: \(check: [^)]+\))?\. The write may have landed\. Re-read the intended field before retrying\./;

test("#63 a renderer-confirmed Chromium write succeeds after a stale native reply", async t => {
	let value = "old";
	const watch = await chromiumValueFixture(t, wanted => wanted === value ? "confirmed" : "different");
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: "old" });
	impl.axSetValue = async (_ref, wanted) => {
		assert.equal(watch.mock.callCount(), 1);
		value = wanted;
		throw new Error('AxFailed: wrote 3 characters, but the field now reads "old"');
	};
	impl.keyChord = async () => {
		throw new Error("BackgroundUnavailable: embedded Chromium requires system keystrokes; no input was sent");
	};

	assert.match(await run("element_set_value", { ref: "e1", value: "New" }), /^value set on e1; verified with a responsive renderer/);
	assert.equal(value, "New");
	assert.deepEqual(called("axSetValue"), [["axSetValue", "e1", "New"]]);
	for (const method of ["axClick", "axKeyChord", "keyChord", "typeText", "raiseWindow"])
		assert.equal(called(method).length, 0, method);
});

test("#60 Chromium distinguishes definite refusals from an unconfirmed write", async () => {
	await chromiumClickFixture("1");
	const args = { ref: "e1", value: "new" };
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: "old" });
	impl.axSetValue = async () => { throw new Error("AxFailed: UI Automation failed: Cannot call SetValue on read only value"); };
	await assert.rejects(start("element_set_value", args), {
		message: "AxUnsupported: the Chromium field is read-only. Ask the user to make the change in an editable control.",
	});
	impl.axSetValue = async () => { throw new Error("AxUnsupported: this control has no writable value"); };
	await assert.rejects(start("element_set_value", args), {
		message: "AxUnsupported: this Chromium control does not expose a writable value. Ask the user to make the change in an editable control.",
	});
	impl.axSetValue = async () => { throw new Error("AxFailed: UI Automation failed during SetValue"); };
	await assert.rejects(start("element_set_value", args), {
		message: "ValueUnconfirmed: the Chromium field retained its previous value after the write attempt. The page may have reverted the write. The write may have landed. Re-read the intended field before retrying.",
	});
	assert.equal(called("axSetValue").length, 3);
	for (const method of ["axClick", "axKeyChord", "keyChord", "typeText", "raiseWindow"])
		assert.equal(called(method).length, 0, method);
});

test("#63 stale Chromium read-only values cannot verify an already-satisfied write", async t => {
	await chromiumValueFixture(t, () => "unconfirmed");
	const compare = t.mock.method(win32Values, "compare", async () => true);
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: "before" });
	impl.axSetValue = async () => { throw new Error("AxFailed: UI Automation failed: Cannot call SetValue on read only value"); };
	await assert.rejects(start("element_set_value", { ref: "e1", value: "before" }), /AxUnsupported: the Chromium field is read-only/);
	assert.equal(compare.mock.callCount(), 0);
	assert.equal(called("axSetValue").length, 1);
});

test("#60 browser writes do not skip a matching but stale initial value", async t => {
	let actual = "different";
	await chromiumValueFixture(t, wanted => wanted === actual ? "confirmed" : "different");
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: "before" });
	impl.axSetValue = async (_ref, value) => { actual = value; };
	assert.match(await run("element_set_value", { ref: "e1", value: "before" }), /^value set on e1; verified with a responsive renderer/);
	assert.equal(actual, "before");
	assert.deepEqual(called("axSetValue"), [["axSetValue", "e1", "before"]]);
});

test("#60 a matching browser cache cannot verify a rejected write", async () => {
	await chromiumClickFixture("1");
	let actual = "kept";
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: "before" });
	impl.axSetValue = async (_ref, value) => {
		// The input validator restores the value while UIA still reports "before".
		actual = value === "before" ? "kept" : value;
	};
	await assert.rejects(start("element_set_value", { ref: "e1", value: "before" }),
		/ValueUnconfirmed: the Chromium readback still matches its pre-write value.*The write may have landed\. Re-read the intended field before retrying\./);
	assert.equal(actual, "kept");
	assert.deepEqual(called("axSetValue"), [["axSetValue", "e1", "before"]]);
	assert.equal(called("axClick").length, 0);
});

test("#60 reports a browser reversion even if a later snapshot matches", async () => {
	await chromiumClickFixture("1");
	const values = ["before", "new", "before", "new"];
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: values.shift() ?? "new" });
	impl.axSetValue = async () => undefined;
	await assert.rejects(start("element_set_value", { ref: "e1", value: "new" }),
		/ValueUnconfirmed: the Chromium field reverted from the requested value during readback/);
	assert.equal(called("axSetValue").length, 1);
});

test("#60 provider acceptance does not verify a protected value", async () => {
	await chromiumClickFixture("1");
	const attributes = impl.axAttributes;
	impl.axAttributes = async ref => [...await attributes(ref), ["IsPassword", "BOOL(true)"]];
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: undefined });
	impl.axSetValue = async () => undefined;
	await assert.rejects(start("element_set_value", { ref: "e1", value: "synthetic-password" }), {
		message: "ValueUnconfirmed: the Chromium field is protected and its value cannot be verified through accessibility. The write may have landed. Re-read the intended field before retrying.",
	});
	assert.equal(called("axSetValue").length, 1);
	assert.equal(called("axNode").length, 1);
});

test("#63 Chromium clears need renderer liveness even when accessibility reports empty", async t => {
	let value = "before";
	await chromiumValueFixture(t, wanted => wanted === value ? "confirmed" : "unconfirmed");
	impl.axNode = async () => ({ ...webButton, role: "textfield", value });
	impl.axSetValue = async () => { value = undefined; };
	await assert.rejects(start("element_set_value", { ref: "e1", value: "" }), rendererUnconfirmed);
	value = "before";
	impl.axSetValue = async () => { value = ""; };
	assert.match(await run("element_set_value", { ref: "e1", value: "" }), /^value set on e1; verified with a responsive renderer/);
	assert.equal(value, "");
});

test("#63 matching Chromium snapshots without a value observer cannot confirm a committed write", async () => {
	await chromiumClickFixture("1");
	let value = "old";
	impl.axNode = async () => ({ ...webButton, role: "textfield", value });
	impl.axSetValue = async (_ref, wanted) => { value = wanted; };
	await assert.rejects(start("element_set_value", { ref: "e1", value: "new" }),
		/ValueUnconfirmed: .*Re-read the intended field before retrying/);
	assert.equal(value, "new");
	assert.equal(called("axSetValue").length, 1);
});

test("#63 cancellation while waiting for Chromium readback stops the value observer", async t => {
	const verifying = deferred();
	const stopped = deferred();
	await chromiumValueFixture(t, () => {
		verifying.resolve();
		return stopped.promise;
	}, () => stopped.resolve("unconfirmed"));
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: "old" });
	impl.axSetValue = async () => undefined;
	const id = ++nextId;
	const cancelled = assert.rejects(start("element_set_value", { ref: "e1", value: "new" }, id),
		/Cancelled: .*after the write started\. It may have applied/);
	await verifying.promise;
	cancelRequest(id);
	await cancelled;
	assert.equal(await stopped.promise, "unconfirmed");
	assert.equal(called("axSetValue").length, 1);
});

test("#60 stop and cancel take priority over browser write preflight decisions", async () => {
	await chromiumClickFixture("1");
	const args = { ref: "e1", value: "new" };
	for (const enabled of [true, false]) {
		impl.axNode = async () => {
			sessions[0].escapeStops++;
			return { ...webButton, role: "textfield", value: "new", enabled };
		};
		await assert.rejects(start("element_set_value", args), /UserStopped: .*Nothing was sent\./);
	}
	const id = ++nextId;
	impl.axNode = async () => {
		cancelRequest(id);
		return webButton;
	};
	await assert.rejects(start("element_set_value", args, id), /Cancelled: .*before writing\. Nothing was sent\./);
	assert.equal(called("axSetValue").length, 0);
});

test("#60 stopping Chromium write verification propagates the original error", async () => {
	await chromiumClickFixture("1");
	const args = { ref: "e1", value: "new" };
	for (const message of ["UserStopped: stop after dispatch", "Cancelled: native verification cancelled"]) {
		let writeStarted = false;
		impl.axNode = async () => {
			if (writeStarted) throw new Error(message);
			return { ...webButton, role: "textfield", value: "old" };
		};
		impl.axSetValue = async () => {
			writeStarted = true;
			throw new Error('AxFailed: wrote 3 characters, but the field now reads "old"');
		};
		await assert.rejects(start("element_set_value", args), { message });
	}
	assert.equal(called("axSetValue").length, 2);
	assert.equal(called("axClick").length, 0);
});

for (const focus of ["not-focusable", "wrong-focus", "focus-call-failed", "focus-read-failed", "lost-foreground", "same-runtime-id"]) {
	test(`#58 Gecko typing reports ${focus} without vetoing or repeating text`, async () => {
		await geckoClickFixture("1");
		const id = "ARRAY(42, 1, 4, -1)";
		const attributes = impl.axAttributes;
		impl.axAttributes = async ref => [
			...await attributes(ref),
			["IsKeyboardFocusable", focus === "not-focusable" ? "BOOL(false)" : "BOOL(true)"],
			["RuntimeId", ref === "e1" || ref === "e4" ? id : "ARRAY(42, 1, 4, -2)"],
		];
		impl.axFocus = async () => {
			if (focus === "focus-call-failed") throw new Error("AxFailed: focus unavailable");
			if (focus === "lost-foreground") {
				const roster = impl.listWindows;
				impl.listWindows = async () => (await roster()).map(win => ({ ...win, focused: win.id === "2" }));
			}
		};
		impl.axFocused = async () => {
			if (focus === "focus-read-failed") throw new Error("AxFailed: focus read unavailable");
			return { ref: focus === "same-runtime-id" ? "e4" : "e3" };
		};
		impl.typeText = async () => undefined;
		const reply = await run("element_type", { ref: "e1", text: "new", takeover: true });
		assert.match(reply, /^element_type: sent/);
		if (focus !== "same-runtime-id") assert.match(reply, /Verification warning: .*focus/i);
		assert.deepEqual(called("typeText"), [["typeText", "1", "new", { takeover: true }]]);
		assert.equal(called("axType").length, 0);
	});
}

for (const reason of ["PermissionDenied: restricted focus", "UserStopped: physical Escape", "Cancelled: focus cancelled"]) {
	test(`Gecko typing preserves hard focus failure: ${reason}`, async () => {
		await geckoClickFixture("1");
		const attributes = impl.axAttributes;
		impl.axAttributes = async ref => [...await attributes(ref), ["IsKeyboardFocusable", "BOOL(true)"]];
		impl.axFocus = async () => { throw new Error(reason); };
		await assert.rejects(start("element_type", { ref: "e1", text: "new", takeover: true }), error => error.message.includes(reason));
		assert.equal(called("typeText").length, 0);
	});
}

test("Gecko link content clicks its link only when the link is requested", async () => {
	await geckoClickFixture("1");
	const link = { ...webButton, role: "link", actions: ["press", "invoke"] };
	const image = { ...webButton, ref: "e5", role: "image", actions: ["press", "invoke"] };
	const label = { ...webButton, ref: "e6", role: "group", actions: ["press", "invoke"] };
	const labelImage = { ...image, ref: "e7" };
	const parent = impl.axParent;
	const attributes = impl.axAttributes;
	let imageFocusable = true;
	impl.axParent = async ref => ref === image.ref ? link : ref === labelImage.ref ? label : parent(ref);
	impl.axAttributes = async ref => [
		...await attributes(ref),
		["IsKeyboardFocusable", ref === image.ref && !imageFocusable ? "BOOL(false)" : "BOOL(true)"],
		["AriaRole", ref === label.ref ? "STRING()" : "STRING(image)"],
	];
	impl.axNode = async ref => [image, label, labelImage, link].find(node => node.ref === ref);
	impl.axElementAt = async () => image;
	impl.axPerform = async () => undefined;

	for (const name of ["element_click", "element_press"]) {
		await assert.rejects(start(name, { ref: image.ref }), /belongs to link e1.*use element_press on e1/);
		for (const ref of [label.ref, labelImage.ref])
			await assert.rejects(start(name, { ref }), /does not expose a distinct activation target.*manually/);
	}
	assert.equal(called("click").length, 0);
	assert.equal(called("axPerform").length, 0);
	imageFocusable = false;
	await run("element_press", { ref: link.ref });
	for (const takeover of [false, true])
		assert.match(await run("element_click", { ref: link.ref, takeover }), /^element_click: sent/);
	assert.equal(called("click").length, 2);
});

for (const role of ["image", "group"]) {
	test(`Gecko can click and invoke an independently actionable ${role}`, async () => {
		await geckoClickFixture("1");
		const node = { ...webButton, role, actions: ["press", "invoke", "scrollintoview"] };
		const layout = { ref: "e12", role: "group", actions: ["scrollintoview"] };
		const caption = { ref: "e13", role: "statictext", childCount: 0, actions: node.actions };
		const document = { ref: "e14", role: "textarea" };
		const tabs = { ref: "e15", role: "group", actions: ["press", "invoke"] };
		const parent = impl.axParent;
		const attributes = impl.axAttributes;
		const parents = { [node.ref]: layout, [caption.ref]: node, [layout.ref]: document, [document.ref]: tabs };
		impl.axParent = async ref => parents[ref] ?? parent(ref);
		impl.axAttributes = async ref => [
			...await attributes(ref),
			["AriaRole", ref === node.ref ? `STRING(${role})` : ref === document.ref ? "STRING(document)" : "STRING()"],
			["AutomationId", "STRING()"],
			["IsKeyboardFocusable", "BOOL(false)"],
		];
		impl.axNode = async () => node;
		impl.axElementAt = async () => role === "image" ? node : caption;
		impl.axPerform = async () => undefined;

		await run("element_press", { ref: node.ref });
		assert.match(await run("element_click", { ref: node.ref, takeover: false }), /^element_click: sent/);
		assert.deepEqual(called("axPerform").map(([, target, action]) => [target, action]), [[node.ref, "press"]]);
		assert.equal(called("click").length, 1);
		assert.equal(called("axClick").length, 0);
	});
}

test("Gecko rejects definite write refusals even when an unverified value matches", async () => {
	await geckoClickFixture("1");
	const args = { ref: "e1", value: "new" };
	impl.axNode = async () => ({ ...webButton, role: "textfield", value: "retained" });
	impl.axSetValue = async () => { throw new Error("AxFailed: UI Automation failed: Cannot call SetValue on read only value"); };
	await assert.rejects(start("element_set_value", args), /AxUnsupported: the Gecko field is read-only/);
	await assert.rejects(start("element_set_value", { ...args, value: "retained" }), /AxUnsupported: the Gecko field is read-only/);

	impl.axSetValue = async () => { throw new Error("AxFailed: field has no writable value pattern"); };
	await assert.rejects(start("element_set_value", args), /AxUnsupported: this Gecko control does not expose a writable value/);
	impl.axNode = async () => webButton;
	await assert.rejects(start("element_set_value", args), /AxUnsupported: this Gecko control does not expose a writable value/);
	assert.equal(called("axSetValue").length, 3);
});

test("a user stop takes priority over a confirmed Gecko value during verification", async () => {
	await geckoClickFixture("1");
	let written = false;
	impl.axNode = async () => {
		if (written) sessions[0].escapeStops++;
		return { ...webButton, role: "textfield", value: written ? "new" : "old" };
	};
	impl.axSetValue = async () => {
		written = true;
		throw new Error('AxFailed: wrote 3 characters, but the field now reads "old"');
	};
	await assert.rejects(start("element_set_value", { ref: "e1", value: "new" }), {
		message: "UserStopped: the user pressed Escape to stop computer input. The value write may have applied. Stop using the computer, tell the user what you did and what remains, and continue only if they ask.",
	});
	assert.equal(called("axSetValue").length, 1);
});

test("a native cancellation during Gecko verification propagates unchanged", async () => {
	await geckoClickFixture("1");
	const reading = deferred();
	let rejectRead;
	let written = false;
	impl.axNode = async () => {
		if (!written) return { ...webButton, role: "textfield", value: "old" };
		reading.resolve();
		return new Promise((_, reject) => { rejectRead = reject; });
	};
	impl.axSetValue = async () => {
		written = true;
		throw new Error('AxFailed: wrote 3 characters, but the field now reads "old"');
	};
	sessions[0].cancel = () => rejectRead?.(new Error("Cancelled: native request was cancelled"));
	const id = ++nextId;
	const result = assert.rejects(start("element_set_value", { ref: "e1", value: "new" }, id), {
		message: "Cancelled: native request was cancelled",
	});
	await reading.promise;
	cancelRequest(id);
	await result;
	assert.equal(called("axSetValue").length, 1);
});
