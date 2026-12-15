import assert from "node:assert/strict";
import { test } from "node:test";
import { InputAudit } from "../server/input-audit.mjs";

const frame = { data: Buffer.from("fixture") };
const result = audit => audit.attach({ content: [{ type: "text", text: "delivered" }] });

test("cancellation releases an in-flight audit without waiting for its capture deadline", async () => {
	let finish, discarded = 0;
	const audit = new InputAudit(async () => ({ capture: () => new Promise(resolve => { finish = resolve; }) }), () => { discarded++; });
	const pending = audit.capture("before", "12");
	await new Promise(resolve => setImmediate(resolve));
	audit.skip();
	await pending;
	assert.deepEqual(audit.captures, []);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(discarded, 1, "the possibly stuck capture worker is discarded, not left waiting on the app");
	finish(frame);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(audit.captures, [], "late pixels cannot attach to the cancelled reply");
});

test("before and after images preserve the action result and capture the requested window", async () => {
	const targets = [];
	const audit = new InputAudit(async () => ({ capture: async target => { targets.push(target); return frame; } }), () => {});
	await audit.capture("before", "12");
	await audit.capture("after", "12");
	const reply = result(audit);
	assert.deepEqual(targets, ["12", "12"]);
	assert.equal(reply.content[0].text, "delivered");
	assert.equal(reply.content.filter(part => part.type === "image").length, 2);
	assert.deepEqual(reply.structuredContent.inputVerification.captures, [
		{ phase: "before", target: "12", captured: true },
		{ phase: "after", target: "12", captured: true },
	]);
});

test("a covered window falls back to the display and reports the missing window evidence", async () => {
	const targets = [];
	const audit = new InputAudit(async () => ({ capture: async target => {
		targets.push(target);
		return target === "12" ? { ...frame, covered: true } : frame;
	} }), () => {});
	await audit.capture("before", "12");
	assert.deepEqual(targets, ["12", "desktop"]);
	assert.deepEqual(audit.captures, [{ phase: "before", target: "desktop", captured: true }]);
	assert.match(audit.warnings.join("\n"), /covered/);
});

test("window-only audits never capture a display after a covered fixture", async () => {
	const previous = process.env.PAOTUI_AUDIT_WINDOW_ONLY;
	process.env.PAOTUI_AUDIT_WINDOW_ONLY = "1";
	try {
		const targets = [];
		const audit = new InputAudit(async () => ({ capture: async target => {
			targets.push(target);
			return { ...frame, covered: true };
		} }), () => {});
		await audit.capture("before", "12");
		assert.deepEqual(targets, ["12"]);
		assert.deepEqual(audit.captures, [{ phase: "before", target: "12", captured: false }]);
	} finally {
		if (previous === undefined) delete process.env.PAOTUI_AUDIT_WINDOW_ONLY;
		else process.env.PAOTUI_AUDIT_WINDOW_ONLY = previous;
	}
});

test("capture and worker failures leave delivery successful with explicit missing evidence", async () => {
	for (const open of [
		async () => { throw new Error("worker unavailable"); },
		async () => ({ capture: async () => { throw null; } }),
	]) {
		const audit = new InputAudit(open, () => {});
		await audit.capture("after", "12");
		const reply = result(audit);
		assert.equal(reply.content[0].text, "delivered");
		assert.deepEqual(audit.captures, [{ phase: "after", target: "12", captured: false }]);
		assert.ok(audit.warnings.length);
	}
});

test("a stuck capture has one phase deadline and late completion cannot add evidence", async t => {
	const setTimer = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (fn, ms) => setTimer(fn, ms === 750 ? 5 : ms));
	let finish, discarded = 0;
	const targets = [];
	const audit = new InputAudit(async () => ({ capture: target => {
		targets.push(target);
		return new Promise(resolve => { finish = resolve; });
	} }), () => { discarded++; });
	await audit.capture("before", "12");
	finish(frame);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(discarded, 1);
	assert.deepEqual(targets, ["12"]);
	assert.deepEqual(audit.captures, [{ phase: "before", target: "12", captured: false }]);
	assert.equal(audit.content.length, 0);
	assert.match(audit.warnings.join("\n"), /exceeded 750 ms/);
});
