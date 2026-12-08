import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { requireSameWindowBounds, withOwnedJobWindow } from "./owned-window-foreground.mjs";
import { requireOwnedOcclusion } from "./owned-window-occlusion.mjs";

export async function wait(label, probe, ms = 5500) {
	const deadline = performance.now() + ms;
	do {
		const result = await probe();
		if (result) return result;
		await sleep(100);
	} while (performance.now() < deadline);
	throw new Error(`Timed out waiting for ${label}`);
}

export function ok(reply, label) {
	assert.equal(reply.error, false, `${label}: ${reply.text}`);
	return reply.text;
}

function requireRunningFixture({ child, title }) {
	if (child) assert.ok(child.exitCode === null && child.signalCode === null, `Fixture ${title} exited`);
}

export function webviewWindows(windows, captureStarts, { node, rootAt, call, requireOcclusion = requireOwnedOcclusion }) {
	const owned = (w, holder, use) => withOwnedJobWindow(windows, w, holder, use);
	const read = (w, name, args, client) => owned(w, undefined, () => call(name, { ...args, target: w.id }, client));
	const readJson = async (w, name, args, client) => JSON.parse(ok(await read(w, name, args, client), name));
	const discover = (label, fixture, matches, ms) => wait(label, async () => {
		const { pid, started: expected } = fixture;
		requireRunningFixture(fixture);
		const found = (await windows()).find(w => w.pid === pid && matches(w));
		if (!found) return;
		let started;
		try {
			started = readFileSync(join(captureStarts, String(found.pid)), "utf8");
		} catch (error) {
			// A window first seen in the final listing can only be admitted on the next discovery.
			if (error.code === "ENOENT") return;
			throw error;
		}
		assert.match(started, /^\d+$/);
		if (expected !== undefined) assert.equal(started, expected, `Owned process start changed: ${found.title}`);
		// A pin records admission, not current job membership.
		return owned({ ...found, started }, undefined, current => {
			requireRunningFixture(fixture);
			if (matches(current)) return { ...current, started };
		});
	}, ms);
	const identify = (app, title = app.title) => discover(title, app, w => w.title === title, 12_000);
	const pickerError = (host, dialog) => discover("owned picker error", host,
		w => w.id !== dialog.id && w.id !== host.id && w.focused === true);
	async function hit(w, n) {
		const x = Math.floor(n.x + n.width / 2), y = Math.floor(n.y + n.height / 2);
		assert.ok(Number.isSafeInteger(x) && Number.isSafeInteger(y));
		const top = await owned(w, undefined, () => rootAt(x, y));
		assert.equal(top, w.id, "Pointer location must be over the inspected fixture window");
		return readJson(w, "ax_element_at", { x, y });
	}
	async function coordinateClick(w, title, takeover) {
		const frame = await owned(w, w);
		const target = await node(w, title);
		assert.equal((await hit(w, target))?.title, title);
		return owned(w, w, current => {
			requireSameWindowBounds(frame, current);
			return call("click", { target: w.id, x: Math.floor(target.x + target.width / 2 - frame.x),
				y: Math.floor(target.y + target.height / 2 - frame.y), frame: "window", takeover });
		});
	}
	async function coveredClick(w, cover, title) {
		const [coverFrame, hostFrame] = await owned(cover, w, (top, host) => [top, host]);
		const covered = await node(w, title);
		assert.equal((await hit(cover, covered))?.title, "Cover clicks 0");
		return owned(cover, w, (top, host) => {
			requireSameWindowBounds(coverFrame, top);
			requireSameWindowBounds(hostFrame, host);
			// No awaited work between the physical probe and dispatch.
			requireOcclusion(w, cover, covered);
			return call("element_click", { ref: covered.ref });
		});
	}
	return { owned, read, readJson, identify, pickerError, hit, coordinateClick, coveredClick };
}
