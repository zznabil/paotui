// Observation-mode safety branches; the live OMP test separately uses the real native addon.
import assert from "node:assert/strict";
import { beforeEach, after, test } from "node:test";
import { encodePng } from "../server/blank.mjs";
process.argv.push("--require-observation");
process.env.PAOTUI_AX_TIMEOUT_MS = "150";
process.env.PAOTUI_CALL_TIMEOUT_MS = "300";
const { callTool, useNative, shutdown } = await import("../server/tools.mjs");
let sessions, windows, field, focus, reads, sends, locked, covered, nextId = 0;
const rgba = Buffer.alloc(4 * 4 * 4, 255);
rgba[0] = 0;
const pixels = encodePng({ width: 4, height: 4, rgba });
class Session {
	constructor() { sessions.push(this); }
	capabilities = { backend: "win32", takeover: true };
	escapeStops = 0;
	get screenState() { return { screenLocked: locked }; }
	setRunDeadline() {}
	cancel() {}
	async close() {}
	async listWindows() { return windows; }
	async axQuery() { await reads(); return [{ ...field, ...(covered ? { covered: true } : {}) }]; }
	async axSnapshot() { await reads(); return { text: `- textfield [ref=${field.ref}]: ${JSON.stringify(field.value)} enabled=${field.enabled}`, covered }; }
	async capture(target) {
		return { target, width: 4, height: 4, sourceWidth: 4, sourceHeight: 4, coordinateWidth: 4, coordinateHeight: 4, data: pixels, covered, screenLocked: locked };
	}
	async observe(target) { return { capture: await this.capture(target), accessibility: await this.axSnapshot() }; }
	async axFocused() { return focus; }
	async axAttributes() { return [["NativeWindowHandle", "I4(12)"], ["ProcessId", "I4(101)"]]; }
	async axSetValue(ref, value) { sends.push([ref, value]); field.value = value; }
	async typeText(target, value) { sends.push([target, value]); }
	async keyChord() { throw new Error("NativeInputError: the next step failed; no input was sent"); }
}
useNative({ DesktopSession: Session });
const call = (name, args = {}) => callTool(name, args, { requestId: ++nextId });
const inspect = async () => (await call("ax_find", { target: "12", role: "textfield" })).structuredContent.paotuiObservation;
beforeEach(async () => {
	await shutdown(10);
	sessions = []; sends = []; locked = false; covered = false; reads = async () => {};
	windows = [{ id: "12", pid: 101, x: 10, y: 20, width: 400, height: 200, title: "Owned fixture", focused: true }];
	field = { ref: "e1", role: "textfield", value: "before", enabled: true, x: 30, y: 50, width: 200, height: 30 };
	focus = { ...field };
});
after(() => shutdown(10));

test("a locked or covered read mints no usable observation", async () => {
	locked = true;
	assert.equal(await inspect(), undefined);
	locked = false; covered = true;
	assert.equal(await inspect(), undefined);
	assert.deepEqual(sends, []);
});

test("observe permits a matching element write using its appended accessibility tree", async () => {
	const result = await call("observe", { target: "12" });
	assert.ok(result.content.some(part => part.type === "image"));
	assert.ok(result.content.some(part => part.type === "text" && part.text.includes("[ref=e1]")));
	await call("element_set_value", { ref: "e1", value: "observed write", observation: result.structuredContent.paotuiObservation.id });
	assert.equal(field.value, "observed write");
	assert.deepEqual(sends, [["e1", "observed write"]]);
});

for (const change of ["ref", "value"]) test(`observe refuses changed accessibility ${change} even when pixels stay identical`, async () => {
	const result = await call("observe", { target: "12" });
	field[change] = change === "ref" ? "e2" : "changed without repaint";
	await assert.rejects(call("element_set_value", { ref: "e1", value: "must not send", observation: result.structuredContent.paotuiObservation.id }),
		/ObservationRequired.*accessibility state changed/);
	assert.deepEqual(sends, []);
	assert.equal(field[change], change === "ref" ? "e2" : "changed without repaint");
});

for (const change of ["owner", "enabled", "lock", "focus"]) test(`the final verifier refuses changed ${change} state`, async () => {
	const observation = (await inspect()).id;
	if (change === "owner") windows[0].pid++;
	if (change === "enabled") field.enabled = false;
	if (change === "lock") locked = true;
	if (change === "focus") focus = { ...focus, ref: "e2" };
	const keyboard = change === "focus";
	await assert.rejects(call(keyboard ? "type_text" : "element_set_value", keyboard ? { target: "12", text: "must not send", observation } : { ref: "e1", value: "must not send", observation }), /ObservationRequired/);
	assert.deepEqual(sends, []);
});

test("Escape takes priority at native delivery and consumes the attempted evidence", async () => {
	const observation = (await inspect()).id;
	for (const session of sessions) session.escapeStops++;
	await assert.rejects(call("element_set_value", { ref: "e1", value: "stopped", observation }), /UserStopped/);
	assert.deepEqual(sends, []);
	await assert.rejects(call("element_set_value", { ref: "e1", value: "replay", observation }), /ObservationRequired/);
});

test("an unavailable or timed-out live verifier never invokes the input delegate", async () => {
	let observation = (await inspect()).id;
	reads = async () => { throw new Error("AccessDenied: native inspection is unavailable"); };
	await assert.rejects(call("element_set_value", { ref: "e1", value: "denied", observation }), /AccessDenied/);
	assert.deepEqual(sends, []);
	reads = async () => {};
	observation = (await inspect()).id;
	reads = () => new Promise(() => {});
	await assert.rejects(call("element_set_value", { ref: "e1", value: "timed out", observation }), /Timeout/);
	assert.deepEqual(sends, []);
});

test("a wrong window and a reset cannot reuse a native observation", async () => {
	let observation = (await inspect()).id;
	await assert.rejects(call("type_text", { target: "13", text: "wrong window", observation }), /differs/);
	observation = (await inspect()).id;
	await call("reset_session");
	await assert.rejects(call("element_set_value", { ref: "e1", value: "old generation", observation }), /ObservationRequired/);
	assert.deepEqual(sends, []);
});

test("partial input keeps its delivered-step report and cannot replay its observation", async () => {
	const observation = (await inspect()).id;
	await assert.rejects(call("type_text", { target: "12", text: "first\tsecond", observation }), /Partial delivery: 1 input step\(s\) completed/);
	assert.equal(sends.length, 1);
	await assert.rejects(call("type_text", { target: "12", text: "first\tsecond", observation }), /ObservationRequired/);
	assert.equal(sends.length, 1);
});

test("the server rechecks an observation after its action waits in the real serial queue", async () => {
	const observation = (await inspect()).id;
	let enter, release;
	const entered = new Promise(resolve => { enter = resolve; });
	const blocked = new Promise(resolve => { release = resolve; });
	let first = true;
	reads = async () => { if (first) { first = false; enter(); await blocked; } };
	const reading = call("ax_find", { target: "12", role: "textfield" });
	await entered;
	const action = call("element_set_value", { ref: "e1", value: "stale queued action", observation });
	field.value = "changed while queued";
	release();
	await reading;
	await assert.rejects(action, /ObservationRequired.*accessibility state changed/);
	assert.deepEqual(sends, []);
});
