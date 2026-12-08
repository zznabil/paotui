import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

export class OwnedForegroundError extends Error {}

export const sameOwnedWindow = (a, b) => a.id === b.id && a.pid === b.pid && a.title === b.title;

export function requireSameWindowBounds(frame, current) {
	assert.ok(current, `Owned window changed before coordinate input: ${frame.title}`);
	assert.ok(frame.x === current.x && frame.y === current.y && frame.width === current.width && frame.height === current.height,
		`Window geometry changed before coordinate input: ${frame.title}. Rerun without moving or resizing the fixture.`);
}

export function jobWindowList(inventory, listWindows) {
	return async checkProcesses => {
		checkProcesses((await inventory.snapshot()).live);
		return listWindows();
	};
}

function exactWindow(list, pin) {
	const current = list.find(window => sameOwnedWindow(window, pin));
	assert.ok(current, `Owned window changed: ${pin.title}`);
	return current;
}

// Check and delegate from the same final listing after all job inventory work.
export async function withOwnedJobWindow(windows, target, holder, use, companion) {
	const list = await windows(live => {
		assert.ok(live.some(p => p.pid === target.pid && p.started === target.started), `Owned process changed: ${target.title}`);
		if (holder && holder !== target)
			assert.ok(live.some(p => p.pid === holder.pid && p.started === holder.started), `Owned foreground process changed: ${holder.title}`);
		if (companion)
			assert.ok(live.some(p => p.pid === companion.pid && p.started === companion.started), `Owned process changed: ${companion.title}`);
	});
	const current = exactWindow(list, target);
	const front = holder === target ? current : holder && list.find(window => sameOwnedWindow(window, holder) && window.focused === true);
	if (holder === target) assert.equal(current.focused, true, `Owned window does not hold foreground: ${target.title}`);
	else if (holder) assert.ok(front, `Owned holder does not hold foreground: ${holder.title}`);
	const adjacent = companion && exactWindow(list, companion);
	return use ? use(current, front, adjacent) : current;
}

export function windowRootAt(x, y) {
	assert.ok(Number.isSafeInteger(x) && Number.isSafeInteger(y));
	return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command",
		"Add-Type -Name Hit -Namespace Scorecard -MemberDefinition '" +
		"[StructLayout(LayoutKind.Sequential)] public struct Point { public int x, y; } " +
		"[DllImport(\"user32.dll\")] private static extern IntPtr WindowFromPoint(Point p); " +
		"[DllImport(\"user32.dll\")] private static extern IntPtr GetAncestor(IntPtr h,uint flags); " +
		"[DllImport(\"user32.dll\")] private static extern bool SetProcessDPIAware(); " +
		"public static long RootAt(int x,int y) { SetProcessDPIAware(); return GetAncestor(WindowFromPoint(new Point { x=x,y=y }),2).ToInt64(); }'; " +
		`[Scorecard.Hit]::RootAt(${x},${y})`], { encoding: "utf8", windowsHide: true }).trim();
}

// Leave activation to Windows or the operator. Never drive input to establish this precondition.
export async function waitForOwnedForeground(child, target, windows, timeout = 45_000, { manual = true } = {}) {
	const deadline = performance.now() + timeout;
	let prompted = false;
	for (;;) {
		const list = await windows().catch(cause => {
			throw new OwnedForegroundError(`Could not read the foreground for ${target.title}: ${cause.message}`, { cause });
		});
		const current = list.find(w => sameOwnedWindow(w, target));
		if (!current || child.pid !== target.pid || child.exitCode !== null || child.signalCode !== null)
			throw new OwnedForegroundError(`Owned fixture identity changed before foreground handoff: ${target.title}`);
		if (current.focused === true) return current;
		const remaining = deadline - performance.now();
		if (remaining <= 0) {
			const reason = timeout ? "did not gain foreground on normal startup" : "does not hold foreground";
			throw new OwnedForegroundError(manual
				? `No foreground handoff for ${target.title}. Select the owned fixture from the Windows taskbar during an approved run.`
				: `Owned fixture ${reason}: ${target.title}`);
		}
		if (manual && !prompted) {
			console.error(`Select the owned fixture ${JSON.stringify(target.title)} (pid ${target.pid}, window ${target.id}) from the Windows taskbar. Leave its controls untouched.`);
			prompted = true;
		}
		await sleep(Math.min(remaining, 100));
	}
}
