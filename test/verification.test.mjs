import assert from "node:assert/strict";
import { test } from "node:test";
import { Observations, guardSession, sessionIdentity } from "../server/verification.mjs";
import extension from "../server/omp-extension.mjs";

test("server observations bind final arguments and consume every attempted receipt", async () => {
	const observations = new Observations();
	let sent = 0;
	const record = () => observations.remember({ target: "12", refs: ["e1"], kind: "ax", verify: async () => { sent++; } });
	let receipt = record();
	assert.throws(() => observations.prepare("element_type", { ref: "e2", observation: receipt.id }), /not inspected/);
	assert.throws(() => observations.prepare("element_type", { ref: "e1", observation: receipt.id }), /no observation/);
	receipt = record();
	assert.throws(() => observations.prepare("type_text", { target: "13", observation: receipt.id }), /differs/);
	receipt = record();
	await observations.prepare("type_text", { target: "window:12", observation: receipt.id })({});
	assert.equal(sent, 1);
	assert.throws(() => observations.prepare("type_text", { target: "12", observation: receipt.id }), /no observation/);
});

test("native replacement, verifier errors and delayed validation never authorise input", async t => {
	const observations = new Observations();
	let verified = 0;
	let receipt = observations.remember({ target: "12", kind: "ax", verify: async () => { verified++; } });
	let validate = observations.prepare("click", { target: "12", observation: receipt.id });
	observations.clear();
	await assert.rejects(validate({}), /native session changed/);
	assert.equal(verified, 0);
	let now = 0;
	t.mock.method(performance, "now", () => now);
	receipt = observations.remember({ target: "12", kind: "ax", verify: async () => { verified++; } });
	validate = observations.prepare("click", { target: "12", observation: receipt.id });
	now = 30001;
	await assert.rejects(validate({}), /expired/);
	assert.equal(verified, 0);
	receipt = observations.remember({ target: "12", kind: "ax", verify: async () => { throw new Error("unavailable verifier"); } });
	await assert.rejects(observations.prepare("click", { target: "12", observation: receipt.id })({}), /unavailable verifier/);
});

test("the native delivery guard runs after waiting and refuses before its delegate", async () => {
	let changed = false, sent = 0;
	const native = { async typeText() { sent++; }, axFind() { return "inspection"; } };
	const guarded = guardSession(native, async () => { if (changed) throw new Error("changed target"); });
	assert.equal(sessionIdentity(guarded), native);
	assert.equal(guarded.axFind(), "inspection");
	changed = true;
	await assert.rejects(guarded.typeText(), /changed target/);
	assert.equal(sent, 0);
	changed = false;
	await guarded.typeText();
	assert.equal(sent, 1);
});

function host() {
	const handlers = new Map();
	const tools = [
		{ name: "desktop_read", mcpServerName: "paotui", mcpToolName: "ax_find", mcpReadOnlyHint: true },
		{ name: "desktop_write", mcpServerName: "paotui", mcpToolName: "element_type", parameters: { properties: { observation: { "x-paotui-observation": 1 } } } },
	];
	extension({ on: (name, handler) => handlers.set(name, handler), getAllTools: () => tools });
	const context = (agent = "one", session = "session") => ({ agent: { id: agent }, sessionManager: { getSessionId: () => session } });
	const call = (input, ctx = context()) => handlers.get("tool_call")({ toolName: "desktop_write", input }, ctx);
	const read = (ctx = context(), isError = false) => handlers.get("tool_result")({ toolName: "desktop_read", isError,
		details: { structuredContent: { observationVerification: { required: true }, paotuiObservation: { protocol: 1, id: "server-owned", target: "12", refs: ["e1"], kind: "ax" } } } }, ctx);
	return { handlers, tools, context, call, read };
}

test("the extension ignores claims, binds successful native evidence, and rejects reuse", () => {
	const h = host();
	assert.equal(h.call({ ref: "e1", observation: "claimed", verified: true }).block, true);
	h.read();
	assert.deepEqual(h.call({ ref: "e1", observation: "claimed" }), { input: { ref: "e1", observation: "server-owned" } });
	assert.equal(h.call({ ref: "e1" }).block, true);
	h.read();
	assert.equal(h.call({ ref: "e2" }).block, true);
	assert.equal(h.call({ ref: "e1" }).block, true);
});

test("errors, lifecycle changes and different host identities cannot share evidence", () => {
	const h = host();
	h.read();
	assert.equal(h.call({ ref: "e1" }, h.context("two")).block, true);
	assert.equal(h.call({ ref: "e1" }, h.context("one", "other")).block, true);
	h.read(undefined, true);
	assert.equal(h.call({ ref: "e1" }).block, true);
	for (const event of ["session_start", "session_switch", "session_shutdown", "session_before_compact"]) {
		h.read(); h.handlers.get(event)();
		assert.equal(h.call({ ref: "e1" }).block, true);
	}
	h.read();
	assert.equal(h.call({ ref: "e1" }, { sessionManager: { getSessionId: () => "session" } }).block, true);
});

test("unknown mutable tools and missing server contracts fail closed without treating shell text as actions", () => {
	const h = host();
	assert.equal(h.handlers.get("tool_call")({ toolName: "bash", input: { command: 'echo "element_type --ref e1"' } }, h.context()), undefined);
	h.read();
	delete h.tools[1].parameters;
	assert.equal(h.call({ ref: "e1" }).block, true);
	h.tools[1].mcpToolName = "future_mutation";
	assert.equal(h.call({}).block, true);
});
