import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { checkLiveHolds } from "./live-hold.mjs";

const target = { id: "52", pid: 8675, title: "paotui-123-hold", started: "123456789" };
const child = { pid: target.pid, exitCode: null, signalCode: null };
const focused = { ...target, focused: true };
const text = (text, isError = false) => ({ isError, content: [{ type: "text", text }] });
const json = value => text(JSON.stringify(value));
const started = async () => target.started;

function client(list, respond) {
	const actions = [];
	return {
		actions,
		async call(name, args) {
			if (name === "list_windows") return json(list());
			if (name.startsWith("hold_")) actions.push([name, args.target]);
			return respond(name);
		},
	};
}

test("live hold sends nothing when normal startup leaves a different window in foreground", async () => {
	const server = client(() => [target, { ...focused, id: "53" }], name => assert.fail(`Unexpected ${name}`));
	await assert.rejects(checkLiveHolds(server, child, target, started, { settle: 1 }), /did not gain foreground on normal startup/);
	assert.deepEqual(server.actions, []);
});

test("startup-only waits for exact foreground without reading pixels or sending input", async () => {
	const frames = [[target, { ...focused, id: "53" }], [focused]];
	const server = client(() => frames.shift(), name => assert.fail(`Unexpected ${name} in startup-only mode`));
	await checkLiveHolds(server, child, target, started, { startupOnly: true, settle: 1000 });
	assert.deepEqual(frames, []);
	assert.deepEqual(server.actions, []);
});

test("a matching title and handle cannot admit a replacement process", async () => {
	for (const [list, processStarted, error] of [
		[() => [{ ...focused, pid: target.pid + 1 }], started, /identity changed/],
		[() => [focused], async () => "123456790", /process start time changed/],
	]) {
		const server = client(list, name => assert.fail(`Unexpected ${name}`));
		await assert.rejects(checkLiveHolds(server, child, target, processStarted, { settle: 0 }), error);
		assert.deepEqual(server.actions, []);
	}
});

test("live hold stops before sending when foreground changes during the process probe", async () => {
	let current = focused, checks = 0;
	const server = client(() => [current], name => {
		if (name === "ax_find") return json([{ value: "" }]);
		assert.fail(`Unexpected ${name}`);
	});
	const processStarted = async () => {
		if (++checks === 2) {
			await Promise.resolve();
			current = target;
		}
		return target.started;
	};
	await assert.rejects(checkLiveHolds(server, child, target, processStarted, { settle: 0 }), /does not hold foreground/);
	assert.deepEqual(server.actions, []);
});

test("losing foreground at screenshot time stops the mouse hold after one confirmed key hold", async () => {
	let hasForeground = true;
	let value = "";
	const server = client(() => [hasForeground ? focused : target], async name => {
		if (name === "ax_find") return json([{ value }]);
		if (name === "hold_keys") {
			await sleep(930);
			value = "x";
			return text("hold_keys: sent");
		}
		if (name === "screenshot") {
			hasForeground = false;
			return { content: [{ type: "text", text: "Caption: 52 full; frame: f1" }, { type: "image", data: "AA==" }] };
		}
		assert.fail(`Unexpected ${name}`);
	});
	await assert.rejects(checkLiveHolds(server, child, target, started, { settle: 0 }), /does not hold foreground/);
	assert.deepEqual(server.actions, [["hold_keys", "52"]]);
});

test("live hold stops on Escape or uncertain delivery without replaying or sending another hold", async () => {
	for (const error of ["UserStopped: physical Escape", "InputFailed: delivery unconfirmed"]) {
		const server = client(() => [focused], name => {
			if (name === "ax_find") return json([{ value: "" }]);
			if (name === "hold_keys") return text(error, true);
			assert.fail(`Unexpected ${name}`);
		});
		await assert.rejects(checkLiveHolds(server, child, target, started, { settle: 0 }), { message: `hold_keys: ${error}` });
		assert.deepEqual(server.actions, [["hold_keys", "52"]]);
	}
});

function runWithCaptureGuard(assertions, registry = false, setup = "") {
	const dir = mkdtempSync(path.join(tmpdir(), "paotui-owned-capture-test-"));
	try {
		const addon = path.join(dir, "desktop.cjs");
		const inventory = new URL("./scorecard-processes.mjs", import.meta.url).href;
		const starts = path.join(dir, "starts");
		// The guard uses the real process query on Windows. Elsewhere use OS liveness with a fixed start.
		if (process.platform !== "win32") writeFileSync(path.join(dir, "powershell.exe"), [
			"#!/bin/sh", 'pid=${4#*Get-Process -Id }', 'pid=${pid%%[!0-9]*}',
			'if kill -0 "$pid" 2>/dev/null; then printf "%s\\n" 123456789; fi',
		].join("\n"), { mode: 0o700 });
		writeFileSync(addon, `module.exports.DesktopSession = class {
			windows = [];
			captures = [];
			holds = [];
			listWindows() { return this.windows; }
			capture(target) {
				this.captures.push(["capture", target]);
				if (target === "window:52") throw new Error("owned window pixels unavailable");
				return { data: Uint8Array.of(1) };
			}
			captureRegion(target) { this.captures.push(["captureRegion", target]); return { data: Uint8Array.of(2) }; }
			observe(target) { this.captures.push(["observe", target]); return { data: Uint8Array.of(3) }; }
			holdKeys(target) { this.holds.push(target); }
			holdMouse(target) { this.holds.push(target); }
		};`);
		const audit = new URL("../server/input-audit.mjs", import.meta.url).href;
		const guard = new URL("./owned-window-capture.mjs", import.meta.url).href;
		const script = `
			import assert from "node:assert/strict";
			import { execFileSync, spawn } from "node:child_process";
			import { once } from "node:events";
			import { writeFileSync } from "node:fs";
			import { createRequire } from "node:module";
			import { InputAudit } from ${JSON.stringify(audit)};
			import { trackOwnedCaptureProcesses } from ${JSON.stringify(inventory)};
			${setup}
			await import(${JSON.stringify(guard)});
			const processStart = pid => process.platform === "win32"
				? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
					"(Get-Process -Id " + pid + ").StartTime.ToUniversalTime().Ticks.ToString()"],
					{ windowsHide: true, encoding: "utf8", timeout: 4000 }).trim() : "123456789";
			const windowFor = pid => ({ id: "52", pid, title: "paotui-123-hold", started: processStart(pid), focused: true });
			const pinPath = process.env.PAOTUI_FIXTURE_HOLD_WINDOW;
			const captureStarts = process.env.PAOTUI_FIXTURE_CAPTURE_STARTS;
			let live = [], listed = [];
			const register = captureStarts && trackOwnedCaptureProcesses({ snapshot: async () => ({ live }) }, captureStarts, "paotui-123-", async () => listed);
			const pin = async identity => {
				if (pinPath) writeFileSync(pinPath, JSON.stringify(identity));
				else {
					live = listed = [identity];
					await register();
				}
			};
			const { DesktopSession } = createRequire(import.meta.url)(process.env.PAOTUI_NATIVE_FILE);
			const session = new DesktopSession({ advisoryVerification: true });
			const routes = ["capture", "captureRegion", "observe"];
			${assertions}
		`;
		execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: dir, windowsHide: true, timeout: 15000, env: {
				...process.env, NODE_OPTIONS: undefined, PAOTUI_TEST_ADDON: undefined, PAOTUI_NATIVE_FILE: addon,
				PAOTUI_FIXTURE_WINDOW_PREFIX: "paotui-123-",
				PAOTUI_FIXTURE_HOLD_WINDOW: registry ? undefined : path.join(dir, "window.json"),
				PAOTUI_FIXTURE_CAPTURE_STARTS: registry ? starts : undefined,
				...(process.platform !== "win32" && { PATH: dir + path.delimiter + process.env.PATH }),
			},
		});
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

test("owned hold preload blocks desktop fallback when a window capture fails", () => {
	runWithCaptureGuard(`
			const target = windowFor(process.pid);
			await pin(target);
			session.windows = [target];
			const audit = new InputAudit(async () => session, () => {});
			const setTimer = globalThis.setTimeout;
			globalThis.setTimeout = (fn, ms, ...args) => setTimer(fn, Math.max(ms, 5000), ...args);
			try { await audit.capture("before", "window:52"); }
			finally { globalThis.setTimeout = setTimer; }
			const reply = audit.attach({ content: [] });
			assert.deepEqual(session.captures, [["capture", "window:52"]]);
			assert.deepEqual(reply.structuredContent.inputVerification.captures, [{ phase: "before", target: "window:52", captured: false }]);
			assert.match(reply.content[0].text, /owned window pixels unavailable/);
			assert.match(reply.content[0].text, /capture of desktop: Live test capture is limited to its owned windows/);
			assert.ok(!reply.content.some(part => part.type === "image"));
			await assert.rejects(session.captureRegion("display:1"), /limited to its owned windows/);
			session.windows = [{ ...target, pid: target.pid + 1 }];
			await assert.rejects(session.observe(target.id), /limited to its owned windows/);
			await assert.rejects(session.holdMouse(target.id, 100, 60, { takeover: false }), /no background hold was sent/);
			await assert.rejects(session.holdKeys(target.id, ["x"], { takeover: true }), /not in foreground; no hold was sent/);
			assert.deepEqual(session.holds, []);
			assert.deepEqual(session.captures, [["capture", "window:52"]]);
	`);
});

for (const registry of [false, true]) {
	const owner = registry ? "job-registered window" : "pinned hold window";
	test(`${owner} rejects a stale start before capture, captureRegion and observe`, () => {
		runWithCaptureGuard(`
			const target = windowFor(process.pid);
			await pin({ ...target, started: String(BigInt(target.started) + 1n) });
			if (register) await pin(target); // A later listing MUST NOT replace the older process pin.
			session.windows = [target];
			for (const method of routes)
				await assert.rejects(session[method](target.id), /start time changed or is unavailable; no pixels were requested/);
			assert.deepEqual(session.captures, []);
		`, registry);
	});

	test(`${owner} captures with a matching start and rechecks it after process exit`, () => {
		runWithCaptureGuard(`
			const owned = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "inherit"], windowsHide: true });
			const exit = once(owned, "exit");
			let target;
			try {
				target = windowFor(owned.pid);
				session.windows = [target];
				if (register) {
					listed = [target];
					await register(); // The matching title alone is not an owned job member.
					await assert.rejects(session.capture(target.id), /limited to its owned windows/);
				}
				await pin(target);
				for (const [i, method] of routes.entries())
					assert.deepEqual((await session[method](target.id)).data, Uint8Array.of(i + 1));
			} finally {
				owned.stdin.end();
				await exit;
			}
			for (const method of routes)
				await assert.rejects(session[method](target.id), /start time changed or is unavailable; no pixels were requested/);
			assert.deepEqual(session.captures, routes.map(method => [method, target.id]));
		`, registry);
	});
}

test("job capture blocks a window replaced during the process probe on all three pixel routes", () => {
	runWithCaptureGuard(`
		const target = windowFor(process.pid);
		await pin(target);
		for (const method of routes) {
			for (const change of [{ id: "53" }, { pid: target.pid + 1 }, { title: target.title + " replacement" }]) {
				session.windows = [target];
				let replaced = false;
				beforeProbeReturns = ({ stdout }) => {
					assert.equal(stdout.trim(), target.started);
					session.windows = [{ ...target, ...change }];
					replaced = true;
				};
				await assert.rejects(session[method](target.id), /limited to its owned windows/);
				assert.ok(replaced);
			}
		}
		assert.deepEqual(session.captures, []);
	`, true, `
		import { syncBuiltinESMExports } from "node:module";
		import { promisify } from "node:util";
		const subprocesses = createRequire(import.meta.url)("node:child_process");
		const probe = promisify(subprocesses.execFile);
		let beforeProbeReturns;
		subprocesses.execFile = Object.assign(subprocesses.execFile.bind(subprocesses), {
			[promisify.custom]: async (...args) => {
				const result = await probe(...args);
				beforeProbeReturns?.(result);
				return result;
			},
		});
		syncBuiltinESMExports();
	`);
});
