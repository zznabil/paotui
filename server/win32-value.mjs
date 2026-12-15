import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);
const powershell = () => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const valueWatchScript = readFileSync(new URL("./win32-value-watch.ps1", import.meta.url), "utf8");

const runtimeIdText = (window, id) =>
	/^\d+$/.test(window.id) && Number.isSafeInteger(window.pid) && /^ARRAY\(-?\d+(?:, -?\d+)*\)$/.test(id)
		? id.slice(6, -1) : undefined;

/** Compare the current unprotected ValuePattern. An unavailable read is distinct from a mismatch. */
async function compareWin32Value(window, id, expected, timeout) {
	if (timeout <= 0) return;
	const runtime = runtimeIdText(window, id);
	if (!runtime) return;
	const command = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]${window.id})
if (!$root -or $root.Current.ProcessId -ne ${window.pid}) { exit 1 }
$id = [int[]]@(${runtime})
$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::RuntimeIdProperty, $id)
$node = $root.FindFirst([System.Windows.Automation.TreeScope]::Subtree, $condition)
if (!$node -or ($node.GetRuntimeId() -join ',') -cne ($id -join ',')) { exit 1 }
if ($node.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsPasswordProperty, $true) -ne $false) { exit 1 }
$value = $node.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::ValueProperty, $true)
$expected = ConvertFrom-Json -InputObject $env:PAOTUI_UIA_EXPECTED
if ($value -is [string]) {
  if ([string]::Equals($value, $expected, [StringComparison]::Ordinal)) { 'match' } else { 'different' }
}
`;
	try {
		const { stdout } = await run(powershell(), ["-NoProfile", "-NonInteractive", "-Command", command], {
			timeout, windowsHide: true, env: { ...process.env, PAOTUI_UIA_EXPECTED: JSON.stringify(expected) },
		});
		const comparison = stdout.trim();
		if (comparison === "match") return true;
		if (comparison === "different") return false;
	} catch {}
}

/** How long an idle warm watcher host stays alive. */
const HOST_IDLE_MS = 5 * 60_000;
const OUTCOMES = ["confirmed", "unconfirmed", "reverted", "different"];

/**
 * One warm PowerShell host that compiled the watcher once and serves one watch
 * at a time. A watch that ends without the host consuming its "verify" line
 * (an early outcome, a stop or a timeout) retires the host, so a stale reader
 * can never swallow the next request.
 */
class WatchHost {
	constructor() {
		const command = watchHostCommand ?? [powershell(), ["-NoProfile", "-Mta", "-NonInteractive", "-Command", valueWatchScript]];
		this.child = spawn(command[0], command[1], {
			windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
		});
		this.busy = false;
		this.closed = false;
		this.listener = undefined;
		this.child.stdin.on("error", () => {});
		this.child.on("error", () => this.retire());
		this.child.once("close", () => {
			this.closed = true;
			this.listener?.("closed");
		});
		createInterface({ input: this.child.stdout }).on("line", line => this.listener?.(line));
		this.idle();
	}

	idle() {
		clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => this.retire(), HOST_IDLE_MS);
		this.idleTimer.unref?.();
	}

	retire() {
		clearTimeout(this.idleTimer);
		this.closed = true;
		try { this.child.kill(); } catch {}
	}
}

let host;
/** Test seam: [file, args] replacing the PowerShell watcher host. */
let watchHostCommand;
export function setWatchHostCommandForTest(command) {
	stopValueWatcher();
	watchHostCommand = command;
}
const takeHost = () => {
	if (!host || host.closed || host.busy) {
		if (host?.busy === false) host.retire();
		host = new WatchHost();
	}
	return host;
};

/** Start the warm watcher host early, so the first Chromium write does not pay its start-up. */
export function warmValueWatcher() {
	if (process.platform === "win32" && (!host || host.closed)) host = new WatchHost();
}

/** Stop the warm host (server shutdown). */
export function stopValueWatcher() {
	host?.retire();
	host = undefined;
}

/** Watch Chromium value changes and check renderer responsiveness before confirming a write. */
function watchWin32Value(window, id, expected, timeout, observeMs = 1500) {
	if (timeout <= 0) return;
	const runtime = runtimeIdText(window, id);
	if (!runtime) return;
	const h = takeHost();
	h.busy = true;
	clearTimeout(h.idleTimer);
	let settled = false, cancelled = false, drainTimer, reason;
	const began = performance.now(), timing = {};
	let resolveReady, resolveResult;
	const ready = new Promise(resolve => { resolveReady = resolve; });
	const result = new Promise(resolve => { resolveResult = resolve; });
	const end = (outcome, inSync) => {
		if (settled) return;
		settled = true;
		clearTimeout(startup);
		clearTimeout(deadline);
		clearTimeout(drainTimer);
		resolveReady(false);
		resolveResult(outcome);
		h.listener = undefined;
		if (inSync && !h.closed) {
			h.busy = false;
			h.idle();
		} else h.retire();
	};
	// Cancel the host's watch and wait for its outcome line, so the host stays in sync.
	const stop = () => {
		if (settled || cancelled) return;
		timing.stoppedMs = Math.round(performance.now() - began);
		cancelled = true;
		if (h.closed) return end("unconfirmed", false);
		h.child.stdin.write("cancel\n");
		drainTimer = setTimeout(() => end("unconfirmed", false), 3000);
	};
	const startup = setTimeout(stop, Math.min(2500, timeout / 2));
	const deadline = setTimeout(stop, timeout);
	h.listener = line => {
		if (line.startsWith("reason ")) reason = line.slice(7, 80);
		else if (line === "ready") {
			timing.readyMs = Math.round(performance.now() - began);
			clearTimeout(startup);
			// A watch already cancelled by its startup bound must not arm a write.
			resolveReady(!cancelled);
		} else if (OUTCOMES.includes(line)) end(cancelled ? "unconfirmed" : line, true);
		else if (line === "closed") end("unconfirmed", false);
	};
	if (h.closed) end("unconfirmed", false);
	else h.child.stdin.write(`watch\t${window.id}\t${window.pid}\t${runtime.replace(/\s+/g, "")}\t${Math.round(observeMs)}\t${Buffer.from(String(expected), "utf8").toString("base64")}\n`);
	return {
		ready,
		finish() {
			if (!settled && !cancelled && !h.closed) { timing.verifyMs = Math.round(performance.now() - began); h.child.stdin.write("verify\n"); }
			return result;
		},
		stop,
		/** Which watcher check left the last outcome unconfirmed, if it said. */
		get reason() { return reason; },
		/** Milliseconds from the watch request to ready, verify and stop. */
		timing,
	};
}

export const win32Values = { compare: compareWin32Value, watch: watchWin32Value };
