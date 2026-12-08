// Advisory verification exercises the same server dispatcher used by every MCP host.
import assert from "node:assert/strict";
import { beforeEach, after, test } from "node:test";
import { encodePng } from "../server/blank.mjs";
process.env.PAOTUI_AX_TIMEOUT_MS = "150";
process.env.PAOTUI_CALL_TIMEOUT_MS = "300";
const { callTool, useNative, shutdown } = await import("../server/tools.mjs");
const { peekSession } = await import("../server/session.mjs");
let sessions, field, sends, captureFailure, nextId = 0;
const pixels = encodePng({ width: 2, height: 2, rgba: Buffer.from([0, 0, 0, 255, ...Array(12).fill(255)]) });
class Session {
	constructor() { sessions.push(this); }
	capabilities = { backend: "win32", takeover: true };
	escapeStops = 0;
	screenState = {};
	setRunDeadline() {}
	cancel() {}
	async close() { this.closed = true; }
	async listWindows() { return [{ id: "12", pid: 101, x: 0, y: 0, width: 400, height: 200, focused: true }]; }
	async axQuery() { return [{ ...field }]; }
	async axNode() { return { ...field }; }
	async axSnapshot() { return { text: `- textfield [ref=e1]: ${JSON.stringify(field.value)}` }; }
	async capture(target) {
		if (captureFailure) throw new Error("CaptureFailed: fixture capture unavailable");
		return { target, width: 2, height: 2, sourceWidth: 2, sourceHeight: 2, coordinateWidth: 2, coordinateHeight: 2, data: pixels };
	}
	async observe(target) { return { capture: await this.capture(target), accessibility: await this.axSnapshot() }; }
	async axAttributes() { return [["NativeWindowHandle", "I4(12)"], ["ProcessId", "I4(101)"]]; }
	async axSetValue(ref, value) { sends.push([ref, value]); field.value = value; }
	async axFocus() { sends.push(["focus"]); }
	async typeText(target, value) { sends.push([target, value]); }
	async keyChord() { throw new Error("InputFailed: input may have been sent"); }
}
useNative({ DesktopSession: Session });
const call = (name, args = {}) => callTool(name, args, { requestId: ++nextId });
const inspect = () => call("ax_find", { target: "12", role: "textfield" });
beforeEach(async () => {
	await shutdown(10);
	sessions = []; sends = []; captureFailure = false;
	field = { ref: "e1", role: "textfield", value: "before", enabled: true, focused: false, x: 30, y: 50, width: 200, height: 30 };
});
after(() => shutdown(10));

for (const context of ["missing", "repeated", "reset", "changed"]) test(`${context} inspection does not veto an element write`, async () => {
	if (context !== "missing") await inspect();
	if (context === "repeated") await call("element_set_value", { ref: "e1", value: "first" });
	if (context === "reset") { await call("reset_session"); await inspect(); }
	if (context === "changed") field.value = "changed since inspection";
	const result = await call("element_set_value", { ref: "e1", value: "delivered" });
	assert.equal(field.value, "delivered");
	assert.deepEqual(sends.at(-1), ["e1", "delivered"]);
	assert.equal(result.structuredContent.inputVerification.blocking, false);
	assert.deepEqual(result.structuredContent.inputVerification.captures.map(capture => capture.phase), ["before", "after"]);
});

test("both capture failures report warnings without dropping or duplicating a write", async () => {
	captureFailure = true;
	const result = await call("element_set_value", { ref: "e1", value: "delivered" });
	assert.deepEqual(sends, [["e1", "delivered"]]);
	assert.equal(field.value, "delivered");
	assert.equal(result.structuredContent.inputVerification.captures.every(capture => !capture.captured), true);
	assert.match(result.structuredContent.inputVerification.warnings.join("\n"), /before capture.*unavailable/);
	assert.match(result.structuredContent.inputVerification.warnings.join("\n"), /after capture.*unavailable/);
});

test("a dead audit worker is replaced before the next input and reset closes its replacement", async () => {
	await call("element_set_value", { ref: "e1", value: "first" });
	const dead = peekSession("audit");
	dead.exited = true;
	dead.capture = async () => { throw new Error("Closed: old worker"); };
	const reply = await call("element_set_value", { ref: "e1", value: "second" });
	assert.equal(reply.content.filter(part => part.type === "image").length, 2);
	assert.deepEqual(sends, [["e1", "first"], ["e1", "second"]]);
	const replacement = peekSession("audit");
	await call("reset_session");
	assert.equal(replacement.closed, true);
});

test("reset during before-capture cancels that input but preserves queued work", async () => {
	let entered, release;
	const started = new Promise(resolve => { entered = resolve; });
	const paused = new Promise(resolve => { release = resolve; });
	let first = true;
	class PausedSession extends Session {
		async capture(target) {
			if (first) { first = false; entered(); await paused; }
			return super.capture(target);
		}
	}
	useNative({ DesktopSession: PausedSession });
	try {
		const active = call("element_set_value", { ref: "e1", value: "cancelled" });
		const cancelled = assert.rejects(active, /Cancelled: .*cancelled before it started/);
		const queued = call("element_set_value", { ref: "e1", value: "queued" });
		await started;
		await call("reset_session");
		release();
		await cancelled;
		await queued;
		assert.deepEqual(sends, [["e1", "queued"]]);
		assert.equal(field.value, "queued");
	} finally {
		release();
		useNative({ DesktopSession: Session });
	}
});

test("an unqueued read cannot steal a failed input's native warning during after-capture", async () => {
	let entered, release, captures = 0;
	const started = new Promise(resolve => { entered = resolve; });
	const paused = new Promise(resolve => { release = resolve; });
	const warning = "The pointer recipient is unconfirmed; input may have reached another window.";
	class WarnedSession extends Session {
		warnings = [];
		get verificationWarnings() { return this.warnings.splice(0); }
		async capture(target) {
			if (++captures === 2) { entered(); await paused; }
			return super.capture(target);
		}
		async typeText(target, value) {
			sends.push([target, value]);
			this.warnings.push(warning);
			throw new Error("InputFailed: delivery is uncertain");
		}
	}
	useNative({ DesktopSession: WarnedSession });
	try {
		const failed = call("type_text", { target: "12", text: "once" }).catch(error => error);
		await started;
		const read = await call("list_windows");
		assert.ok(!read.content.some(part => part.text?.includes(warning)));
		assert.ok(!read.structuredContent?.verificationWarnings?.includes(warning));
		release();
		const error = await failed;
		assert.match(error.message, /delivery is uncertain/);
		assert.deepEqual(error.structured.verificationWarnings, [warning]);
		assert.ok(error.content.some(part => part.text?.includes(warning)));
		assert.deepEqual(sends, [["12", "once"]]);
	} finally {
		release();
		useNative({ DesktopSession: Session });
	}
});

test("unconfirmed focus reports the actual outcome instead of an input refusal", async () => {
	const result = await call("element_focus", { ref: "e1" });
	assert.deepEqual(sends, [["focus"]]);
	assert.match(result.content.map(part => part.text ?? "").join("\n"), /FocusUnconfirmed/);
	assert.match(result.content[0].text, /focus requested.*unconfirmed/);
});

for (const reason of ["AxFailed: focus read unavailable", "PermissionDenied: focus read denied", "UserStopped: physical Escape", "Cancelled: focus read cancelled"]) {
	test(`element_focus preserves the post-read outcome: ${reason}`, async () => {
		class FocusReadSession extends Session {
			async axNode() { throw new Error(reason); }
		}
		useNative({ DesktopSession: FocusReadSession });
		try {
			const action = call("element_focus", { ref: "e1" });
			if (reason.startsWith("AxFailed:")) {
				const reply = await action;
				assert.match(reply.content.map(part => part.text ?? "").join("\n"), /Focus verification failed: AxFailed: focus read unavailable/);
			} else await assert.rejects(action, error => error.message.includes(reason));
			assert.deepEqual(sends, [["focus"]]);
		} finally { useNative({ DesktopSession: Session }); }
	});
}

test("Escape still stops delivery even when observation and captures fail", async () => {
	await inspect();
	for (const session of sessions) session.escapeStops++;
	captureFailure = true;
	await assert.rejects(call("element_set_value", { ref: "e1", value: "stopped" }), /UserStopped/);
	assert.deepEqual(sends, []);
});

test("uncertain partial input remains an error with no automatic replay", async () => {
	await assert.rejects(call("type_text", { target: "12", text: "first\tsecond" }), error => {
		assert.match(error.message, /input may have been sent/);
		assert.match(error.message, /Partial delivery: 1 input step/);
		assert.ok(error.structured.inputVerification);
		return true;
	});
	assert.deepEqual(sends, [["12", "first"]]);
});
