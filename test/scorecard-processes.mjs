import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./scorecard-processes.ps1", import.meta.url));

async function bounded(promise) {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error("Process inventory helper timed out")), 10_000);
		})]);
	} finally { clearTimeout(timer); }
}

export async function startProcessInventory(rootPid = process.pid) {
	const child = spawn("powershell.exe", ["-NoProfile", "-File", script, "-RootPid", String(rootPid)],
		{ windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
	let stderr = "";
	child.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-2000); });
	child.stdin.on("error", () => {}); // A failed helper is reported through its exit or stdout.
	const exit = new Promise(resolve => {
		child.once("exit", code => resolve({ code }));
		child.once("error", error => resolve({ error }));
	});
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const read = async expected => {
		const message = await bounded(lines.next());
		if (message.done) throw new Error(stderr.trim() || "Process inventory helper exited");
		const result = JSON.parse(message.value);
		if (result.status !== expected) throw new Error("Unexpected process inventory response");
		return result;
	};
	const stop = async () => {
		child.stdin.end();
		try {
			const result = await bounded(exit);
			if (result.code !== 0) throw new Error(stderr.trim() || result.error?.message || "Process inventory helper failed");
		} catch (error) {
			child.kill();
			throw error;
		}
	};
	try {
		const identity = await read("ready");
		return {
			identity,
			async snapshot() {
				child.stdin.write("\n");
				return read("inventory");
			},
			stop,
		};
	} catch (error) {
		await stop().catch(() => {});
		throw error;
	}
}

// Pass this profile to the picker process at startup; its Desktop must exist before then.
export function preparePickerProfile(scratch) {
	const profile = join(scratch, "picker-home");
	mkdirSync(join(profile, "Desktop"), { recursive: true });
	return profile;
}

export function trackOwnedCaptureProcesses(inventory, directory, prefix, listWindows) {
	mkdirSync(directory);
	const pinned = new Set();
	return async checkProcesses => {
		let live = checkProcesses ? (await inventory.snapshot()).live : undefined;
		const observed = await listWindows();
		let pending;
		for (const { pid, title } of observed)
			if (title.startsWith(prefix) && !pinned.has(pid)) (pending ??= new Set()).add(pid);
		if (pending) ({ live } = await inventory.snapshot());
		checkProcesses?.(live);
		if (!pending) return observed;
		for (const { pid, started } of live) {
			if (!pending.has(pid) || pinned.has(pid)) continue;
			writeFileSync(join(directory, String(pid)), started, { flag: "wx" });
			// Never replace a pin if Windows later reuses its PID.
			pinned.add(pid);
		}
		// Admission awaited the job. Discard that observation and do not admit from the final read.
		return listWindows();
	};
}
