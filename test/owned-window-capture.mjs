// Preload in a live test's MCP children only. Do not send display pixels to the client.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const file = process.env.PAOTUI_NATIVE_FILE;
const prefix = process.env.PAOTUI_FIXTURE_WINDOW_PREFIX;
const holdWindowFile = process.env.PAOTUI_FIXTURE_HOLD_WINDOW;
const captureStarts = process.env.PAOTUI_FIXTURE_CAPTURE_STARTS;
if (!file || !isAbsolute(file) || !/^paotui-\d+-$/.test(prefix ?? "") || process.env.PAOTUI_TEST_ADDON ||
	(holdWindowFile ? !isAbsolute(holdWindowFile) : !captureStarts || !isAbsolute(captureStarts)))
	throw new Error("Live capture requires a fixture window prefix, pinned process identity, and an absolute path to a real addon");
const addon = createRequire(import.meta.url)(file);
const { DesktopSession } = addon;
const prototype = DesktopSession.prototype;
const run = promisify(execFile);
const validPid = pid => Number.isSafeInteger(pid) && pid > 0;
const validStart = started => typeof started === "string" && /^[1-9]\d*$/.test(started);
const windowId = target => /^(?:window:)?([1-9]\d*)$/.exec(String(target))?.[1];
let pinned;
function holdWindow() {
	if (!pinned) {
		const identity = JSON.parse(readFileSync(holdWindowFile, "utf8"));
		if (!validPid(identity.pid) || !validStart(identity.started) ||
			typeof identity.id !== "string" || !/^[1-9]\d*$/.test(identity.id) || !identity.title?.startsWith(prefix))
			throw new Error("Missing exact owned hold window identity");
		pinned = identity;
	}
	return pinned;
}

async function processMatches(pid, started) {
	const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
		`$ErrorActionPreference='Stop'; $p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().Ticks.ToString() }; exit 0`],
		{ windowsHide: true, encoding: "utf8", timeout: 4000 });
	return stdout.trim() === started;
}

async function ownedWindow(session, id, hold) {
	return (await session.listWindows()).find(w => String(w.id) === id &&
		(hold ? w.pid === hold.pid && w.title === hold.title && w.focused === true : w.title.startsWith(prefix)));
}

function registeredStart(pid) {
	try { return readFileSync(join(captureStarts, String(pid)), "utf8"); }
	catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
}

async function requireCaptureStart(pid, started) {
	if (!await processMatches(pid, started))
		throw new Error("The owned fixture process start time changed or is unavailable; no pixels were requested");
}

async function canCapture(session, id) {
	if (!id) return false;
	if (holdWindowFile) {
		const hold = holdWindow();
		if (id !== hold.id) return false;
		await requireCaptureStart(hold.pid, hold.started);
		// Keep the foreground check immediately before the native capture.
		return !!await ownedWindow(session, id, hold);
	}
	const window = await ownedWindow(session, id);
	if (!window) return false;
	const { pid, title } = window;
	if (!validPid(pid)) return false;
	const started = registeredStart(pid);
	if (!validStart(started)) return false;
	await requireCaptureStart(pid, started);
	// The HWND may belong to a different window after the asynchronous process probe.
	const current = await ownedWindow(session, id);
	return current?.pid === pid && current.title === title;
}

for (const method of ["capture", "captureRegion", "observe"]) {
	const native = prototype[method];
	if (typeof native !== "function") throw new Error(`Fixture addon has no ${method}`);
	prototype[method] = async function (target, ...args) {
		if (!await canCapture(this, windowId(target)))
			throw new Error("Live test capture is limited to its owned windows");
		return native.call(this, target, ...args);
	};
}

if (holdWindowFile) {
	// Keep native foreground and hit tests blocking for this live fixture, not for the installed server.
	addon.DesktopSession = new Proxy(DesktopSession, {
		construct(target, [options], newTarget) {
			return Reflect.construct(target, [{ ...options, advisoryVerification: false }], newTarget);
		},
	});
	for (const method of ["holdKeys", "holdMouse"]) {
		const native = prototype[method];
		if (typeof native !== "function") throw new Error(`Fixture addon has no ${method}`);
		prototype[method] = async function (target, ...args) {
			// Do not take the server's background fallback after a refused activation.
			if (args.at(-1).takeover !== true)
				throw new Error("Owned hold requires verified takeover; no background hold was sent");
			const hold = holdWindow();
			if (!await processMatches(hold.pid, hold.started))
				throw new Error("The owned fixture process start time changed; no hold was sent");
			// The audit may have delayed delivery since the client checked foreground.
			const id = windowId(target);
			if (id !== hold.id || !await ownedWindow(this, id, hold))
				throw new Error("The exact owned fixture is not in foreground; no hold was sent");
			return native.call(this, target, ...args);
		};
	}
}
