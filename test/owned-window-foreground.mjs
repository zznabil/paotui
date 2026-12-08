import { setTimeout as sleep } from "node:timers/promises";

export class OwnedForegroundError extends Error {}

// Leave activation to Windows or the operator. Never drive input to establish this precondition.
export async function waitForOwnedForeground(child, target, windows, timeout = 45_000) {
	const deadline = performance.now() + timeout;
	let prompted = false;
	for (;;) {
		const list = await windows().catch(cause => {
			throw new OwnedForegroundError(`Could not read the foreground for ${target.title}: ${cause.message}`, { cause });
		});
		const current = list.find(w => w.id === target.id && w.pid === target.pid && w.title === target.title);
		if (!current || child.pid !== target.pid || child.exitCode !== null || child.signalCode !== null)
			throw new OwnedForegroundError(`Owned fixture identity changed before foreground handoff: ${target.title}`);
		if (current.focused) return current;
		const remaining = deadline - performance.now();
		if (remaining <= 0)
			throw new OwnedForegroundError(`No foreground handoff for ${target.title}. Select the owned fixture from the Windows taskbar during an approved run.`);
		if (!prompted) {
			console.error(`Select the owned fixture ${JSON.stringify(target.title)} (pid ${target.pid}, window ${target.id}) from the Windows taskbar. Leave its controls untouched.`);
			prompted = true;
		}
		await sleep(Math.min(remaining, 100));
	}
}
