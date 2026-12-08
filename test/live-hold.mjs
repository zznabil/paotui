// Live Windows check for hold_keys, hold_mouse and list_windows wait. Use an approved desktop slot.
// Set PAOTUI_NATIVE_FILE to the candidate addon and run node test/live-hold.mjs [--startup-only].
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startServer, textOf } from "./client.mjs";
import { waitForOwnedForeground } from "./owned-window-foreground.mjs";
import { startProcessInventory } from "./scorecard-processes.mjs";

async function call(server, tool, args, allowError = false) {
	const reply = await server.call(tool, args);
	const text = textOf(reply);
	if (reply.error || /\bUserStopped:/.test(text) || (reply.isError && !allowError))
		throw new Error(`${tool}: ${text || reply.error?.message || "request failed"}`);
	return reply;
}

function check(label, passed, detail = "") {
	const message = detail ? `${label} — ${detail}` : label;
	if (!passed) throw new Error(message);
	console.log(`PASS ${message}`);
}

const windows = async (server, title, wait) => JSON.parse(textOf(await call(server, "list_windows", { title, wait })));

export async function checkLiveHolds(server, child, win, processStarted, { settle = 5000, startupOnly = false } = {}) {
	const foreground = timeout => waitForOwnedForeground(child, win, async () => {
		if (await processStarted() !== win.started) throw new Error("owned fixture process start time changed or is unavailable");
		return windows(server, win.title);
	}, timeout, { manual: false });
	const edit = async () => JSON.parse(textOf(await call(server, "ax_find", { target: win.id, role: "textfield", limit: 1 })))[0];
	await foreground(settle);
	if (startupOnly) {
		console.log("PASS exact scratch window gained foreground without capture or input");
		return;
	}
	check("scratch text box starts empty", ((await edit()).value ?? "") === "");

	await foreground(0);
	const t1 = performance.now();
	const held = await call(server, "hold_keys", { target: win.id, keys: ["x"], duration: 1 });
	const heldMs = performance.now() - t1;
	const value = (await edit()).value ?? "";
	check("hold_keys held 1 s and the key landed", heldMs >= 900 && /x/.test(value),
		`took ${Math.round(heldMs)} ms, value=${JSON.stringify(value)}; ${textOf(held).split("\n")[0]}`);

	const frame = await call(server, "screenshot", { target: win.id });
	check("scratch window screenshot is usable", /^Caption: .* full;/m.test(textOf(frame)) &&
		frame.content.some(part => part.type === "image" && part.data));
	await foreground(0);
	const t2 = performance.now();
	await call(server, "hold_mouse", { target: win.id, x: 100, y: 60, duration: 0.6, button: "left" });
	const mouseMs = performance.now() - t2;
	check("hold_mouse held 0.6 s and released", mouseMs >= 550 && mouseMs < 15000 && ((await edit()).value ?? "") === value,
		`took ${Math.round(mouseMs)} ms, text unchanged`);

	await foreground(0);
	const bad = await call(server, "hold_keys", { target: win.id, keys: ["x"], duration: 101 }, true);
	check("hold_keys rejects duration 101 before sending", bad.isError === true &&
		/range 0\.\.100.*nothing was sent/.test(textOf(bad)) && (await edit()).value === value);
}

async function within(start, message) {
	let timer;
	try {
		return await Promise.race([start(), new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(message)), 5000);
		})]);
	} finally { clearTimeout(timer); }
}

async function runLiveHold(startupOnly) {
	const file = process.env.PAOTUI_NATIVE_FILE;
	if (!file || !path.isAbsolute(file)) throw new Error("Set PAOTUI_NATIVE_FILE to the absolute candidate addon path");
	const addon = realpathSync(file);
	const dir = mkdtempSync(path.join(tmpdir(), "paotui-hold-"));
	const identityFile = path.join(dir, "window.json");
	const prefix = `paotui-${process.pid}-`;
	const title = `${prefix}hold`;
	const script =
		"Add-Type -AssemblyName System.Windows.Forms; " +
		`$f=New-Object Windows.Forms.Form; $f.Text='${title}'; $f.Width=420; $f.Height=220; ` +
		"$t=New-Object Windows.Forms.TextBox; $t.Multiline=$true; $t.Dock='Fill'; $f.Controls.Add($t); " +
		(startupOnly ? "" : "$f.Add_Shown({$t.Focus()}); ") +
		// The fixture closes itself if the parent cannot terminate it.
		"$timer=New-Object Windows.Forms.Timer; $timer.Interval=30000; " +
		"$timer.Add_Tick({$timer.Stop(); $f.Close()}); $timer.Start(); [void]$f.ShowDialog()";
	const guard = new URL("./owned-window-capture.mjs", import.meta.url).href;
	const failures = [];
	let inventory, server, child, launch, closed, fixtureError;
	let stderr = "";
	try {
		inventory = await startProcessInventory();
		server = startServer({
			PAOTUI_NATIVE_FILE: addon, PAOTUI_DATA_DIR: path.join(dir, "data"), PAOTUI_FIXTURE_WINDOW_PREFIX: prefix,
			PAOTUI_FIXTURE_HOLD_WINDOW: identityFile,
			NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${guard}`].filter(Boolean).join(" "),
		}, process.env.PAOTUI_TRIAL_SERVER);
		if (!(await server.init()).result) throw new Error("MCP fixture server did not initialise");
		const caps = JSON.parse(textOf(await call(server, "capabilities")));
		if (caps.takeoverSetting !== "prefer" || caps.screenState?.screenLocked !== false || caps.screenState?.displayAsleep !== false)
			throw new Error("Live holds require default prefer takeover and a verified unlocked, awake desktop");

		// Verify list_windows returns when the fixture appears, rather than at the deadline.
		launch = setTimeout(() => {
			child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
				// Hiding the PowerShell process also hides its first WinForms window.
				windowsHide: false, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, TEMP: dir, TMP: dir },
			});
			child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
			child.once("error", error => { fixtureError = error; });
			closed = new Promise(resolve => child.once("close", resolve));
		}, 1500);
		const t0 = performance.now();
		const win = (await windows(server, title, 9000)).find(w => w.title === title && w.pid === child?.pid);
		const waited = performance.now() - t0;
		if (!win) throw fixtureError ?? new Error(stderr.trim() || "scratch window did not appear in the fixture process");
		check("list_windows wait caught the owned window", waited >= 1000 && waited < 9000, `waited ${Math.round(waited)} ms`);
		const processStarted = async () => (await inventory.snapshot()).live.find(p => p.pid === child.pid)?.started;
		const started = await processStarted();
		if (typeof win.id !== "string" || !/^[1-9]\d*$/.test(win.id) || !started)
			throw new Error("Could not pin the scratch window handle and process start time");
		const target = { id: win.id, pid: win.pid, title, started };
		writeFileSync(identityFile, JSON.stringify(target), { flag: "wx" });
		console.log(`Owned scratch identity: ${JSON.stringify(target)}`);
		await checkLiveHolds(server, child, target, processStarted, { startupOnly });
	} catch (error) { failures.push(error); }
	finally {
		clearTimeout(launch);
		try {
			if (child) {
				if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
				await within(async () => {
					await closed;
					if (fixtureError) throw fixtureError;
					check("scratch window and process closed", !(await windows(server, title)).some(w => w.title === title && w.pid === child.pid));
				}, `Could not verify exit of the scratch process ${child.pid} and its window`);
			}
		} catch (error) { failures.push(error); }
		server?.close();
		if (inventory) {
			try {
				const deadline = performance.now() + 5000;
				for (;;) {
					const job = await inventory.snapshot();
					if (job.rootPresent && job.active === 1 && !job.live.length && job.total === job.admissions.length &&
						(!child?.pid || job.admissions.includes(child.pid))) {
						console.log(`PASS verified exit of all ${job.total - 1} owned child processes`);
						break;
					}
					if (performance.now() >= deadline) throw new Error("Could not verify that all owned child processes exited");
					await sleep(100);
				}
			} catch (error) {
				failures.push(error);
				server?.close({ force: true });
			}
			try { await inventory.stop(); }
			catch (error) { failures.push(error); }
		}
		try { rmSync(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 200 }); }
		catch (error) { failures.push(error); }
	}
	if (failures.length) throw new Error(failures.map(error => error.message).join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	if (args.length && (args.length !== 1 || args[0] !== "--startup-only")) {
		console.error("Usage: node test/live-hold.mjs [--startup-only]");
		process.exitCode = 2;
	} else if (process.platform !== "win32") console.log("skipped: Windows only");
	else try { await runLiveHold(args.length === 1); }
	catch (error) {
		console.error(`FAIL run — ${error.message}`);
		process.exitCode = 1;
	}
}
