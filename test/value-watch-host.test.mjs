import test from "node:test";
import assert from "node:assert/strict";
import { setWatchHostCommandForTest, win32Values } from "../server/win32-value.mjs";

// A host that answers "ready" only after the watch's startup bound, then reports its outcome.
const lateHost = ms => [process.execPath, ["-e", `
	const rl = require("node:readline").createInterface({ input: process.stdin });
	rl.on("line", line => {
		if (line.startsWith("watch\\t")) setTimeout(() => console.log("ready"), ${ms});
		else if (line === "cancel") setTimeout(() => { console.log("reason cancelled"); console.log("unconfirmed"); }, ${ms} + 50);
	});
`]];

test("a watch cancelled by its startup bound never arms a write, even if ready arrives later", { timeout: 10000 }, async t => {
	setWatchHostCommandForTest(lateHost(400));
	t.after(() => setWatchHostCommandForTest(undefined));
	// timeout 400 ms: the startup bound is min(2500, 200) ms, before the late "ready".
	const watch = win32Values.watch({ id: "1", pid: 2 }, "ARRAY(42, 1)", "x", 400);
	assert.ok(watch);
	assert.equal(await watch.ready, false, "late ready after cancellation must not arm the write");
	assert.equal(await watch.finish(), "unconfirmed");
	assert.equal(watch.reason, "cancelled");
	assert.ok(watch.timing.stoppedMs >= 150 && watch.timing.stoppedMs < 400, JSON.stringify(watch.timing));
});
